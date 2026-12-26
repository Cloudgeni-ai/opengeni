import type { McpElicitationAnswer } from "@opengeni/contracts/mcp-elicitation-model";
import { formatApprovalToolName } from "@opengeni/react/approval-review-model";
import { type OpenGeniText, createOpenGeniText } from "@opengeni/react/messages";
import type { PendingApproval, StandingApproval } from "@opengeni/react/session";
import type {
  ApprovalAccessAllowedIn,
  ApprovalAccessNeeded,
} from "@opengeni/react/approval-review-model";
import type { ToolReviewEdits } from "@opengeni/sdk";
import {
  type HumanInputFormMessages,
  defaultHumanInputFormMessages,
} from "@opengeni/react/timeline-model";
import { type ReactNode, createContext, useContext, useMemo } from "react";
import { Text, type TextStyle, useWindowDimensions, View } from "react-native";
import type { ApprovalReviewLoader } from "../approval-reviews";
import type { NativeMarkdownRenderer } from "../message-timeline/types";
import { type SecretFieldMessages, defaultSecretFieldMessages } from "../secret-field-model";
import type { NativeSkillReviewLoader } from "../skill-review";

export const HumanInputMessagesContext = createContext<HumanInputFormMessages>(
  defaultHumanInputFormMessages(createOpenGeniText()),
);

export const SecretFieldMessagesContext = createContext<SecretFieldMessages>(
  defaultSecretFieldMessages(createOpenGeniText()),
);

export const QuestionMarkdownContext = createContext<NativeMarkdownRenderer | undefined>(undefined);

export const SkillReviewLoaderContext = createContext<NativeSkillReviewLoader | undefined>(
  undefined,
);

/** Emphasis, code, links, lists or line breaks: text a plain label would show raw. */
const MARKDOWN_SYNTAX = /[*_`#[\]]|https?:\/\/|\n/;

/**
 * Question copy as the web form shows it (inline Markdown, so links and
 * emphasis work). Plain text keeps the card's own type style; only copy that
 * actually carries Markdown goes through the conversation's renderer.
 */
export function QuestionText({
  text,
  style,
  tone,
  prefix,
  suffix,
  maxFontSizeMultiplier,
}: {
  text: string;
  style: TextStyle;
  tone: "body" | "muted";
  /** Plain lead-in kept outside the Markdown, such as a "2. " step number. */
  prefix?: string;
  suffix?: ReactNode;
  /** For a heading: how far it follows the phone's text size. */
  maxFontSizeMultiplier?: number;
}) {
  const render = useContext(QuestionMarkdownContext);
  const { fontScale } = useWindowDimensions();
  // The Markdown renderer has no limit of its own, so its sizes carry it.
  const held = Math.min(1, (maxFontSizeMultiplier ?? fontScale) / fontScale);
  // Callers build the style inline; keep it stable for the Markdown renderer.
  const styleKey = JSON.stringify(style);
  const textStyle = useMemo(() => {
    const { fontSize, lineHeight } = style;
    if (held === 1) return style;
    return {
      ...style,
      ...(fontSize ? { fontSize: fontSize * held } : {}),
      ...(lineHeight ? { lineHeight: lineHeight * held } : {}),
    };
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- keyed on the style's content
  }, [styleKey, held]);
  if (!render || !MARKDOWN_SYNTAX.test(text))
    return (
      <Text style={style} maxFontSizeMultiplier={maxFontSizeMultiplier}>
        {prefix}
        {text}
        {suffix}
      </Text>
    );
  return (
    <View style={{ flexDirection: "row", alignItems: "flex-start" }}>
      {prefix ? (
        <Text style={style} maxFontSizeMultiplier={maxFontSizeMultiplier}>
          {prefix}
        </Text>
      ) : null}
      <View style={{ flexShrink: 1, minWidth: 0 }}>{render(text, { tone, textStyle })}</View>
      {suffix ? (
        <Text style={style} maxFontSizeMultiplier={maxFontSizeMultiplier}>
          {suffix}
        </Text>
      ) : null}
    </View>
  );
}

export interface ApprovalStripMessages {
  approve: string;
  reject: string;
  approved: string;
  rejected: string;
  /**
   * The card's quiet status line while one action waits ("Approval
   * needed"); several read "3 waiting".
   */
  status?: string | undefined;
  /** The tool's readable name, preferred over a runtime title only in the compact loading state. */
  formatToolName: (name: string) => string;
}

export const defaultApprovalStripMessages = (t: OpenGeniText): ApprovalStripMessages => ({
  approve: t("native.timeline.decisions.approve"),
  reject: t("native.timeline.decisions.reject"),
  approved: t("native.timeline.decisions.approved"),
  rejected: t("native.timeline.decisions.rejected"),
  formatToolName: (name) => formatApprovalToolName(t, name),
});

export interface ApprovalStripProps {
  approvals: PendingApproval[];
  /**
   * Folded into a one-line bar (title, status and a chevron) so the
   * conversation behind it can be read; a tap or an upward drag unfolds it.
   * The bar stays until every request is answered. Without it the strip
   * folds itself (`useApprovalStripCollapse`): a request not seen before
   * always arrives unfolded.
   */
  collapsed?: boolean | undefined;
  onCollapsedChange?: ((collapsed: boolean) => void) | undefined;
  /**
   * `answer` is present when approving answers its MCP server's question
   * (`approval.elicitation`): the answers and the round they answer. Send
   * both with the decision. Resolve `false` when the person chose not to go on
   * after all and nothing was sent: the card then stays as it was.
   */
  onDecide: (
    approvalId: string,
    decision: "approve" | "reject",
    answer?: McpElicitationAnswer,
  ) => void | false | Promise<void | false>;
  /**
   * Approve the person's own version of an email: send `edits` with the
   * decision, and reject when it doesn't get through. The card offers Edit
   * only when this is given and the server allows it (`review.editable`).
   * `false` as for `onDecide`.
   */
  onApproveEdited?:
    | ((approvalId: string, edits: ToolReviewEdits) => Promise<void | false>)
    | undefined;
  /** Puts text on the clipboard: lets a person copy their own version that wasn't sent. */
  onCopy?: ((text: string) => void) | undefined;
  /**
   * Approving an action whose account lacks access (`review.accessNeeded`)
   * asks its provider for it first, as on the web. Resolve `true` once the
   * account has it: the approval then goes through. Resolve `false`, or
   * reject with a line the person can read, to leave the action waiting.
   * `signal` ends when the person declines instead or the action goes.
   * Without it the card says the access is missing.
   */
  onAllowAccess?:
    | ((
        access: ApprovalAccessNeeded,
        approval: PendingApproval,
        signal: AbortSignal,
      ) => Promise<boolean>)
    | undefined;
  /**
   * Where `onAllowAccess` lets the person allow it, so the card can say what
   * the press does: `"here"` when it asks the provider and the action then goes
   * ahead, `"chat"` when it only opens the chat. Without it the card says no more
   * than that the provider will ask.
   */
  accessAllowedIn?: ApprovalAccessAllowedIn | undefined;
  messages?: Partial<ApprovalStripMessages> | undefined;
  /**
   * The review each card shows, as the web `ApprovalSurface`'s `loadReview`
   * reads it: the server's (`client.getToolActionReview`) or the host's own
   * `ToolActionReview`, with a plain title, consequence and the fields worth
   * reading. While it loads the card shows what the call itself says and
   * holds Approve; resolving `null` (or a 404) keeps the standard card, and a
   * failed read shows the standard card with Try again. The approval decided
   * never changes.
   */
  loadReview?: ApprovalReviewLoader | undefined;
  /** Set false to show only the heading and account until the review arrives. Defaults to true. */
  showArgumentsWhileLoading?: boolean | undefined;
  /**
   * With several actions waiting, whether the stack offers "Approve all"
   * (default true). Turn it off when any waiting action should be approved
   * only on its own card, such as one that can't be undone; "Decline all"
   * stays.
   */
  allowApproveAll?: boolean | undefined;
  /** A second way to approve on the cards it is offered for, which also changes what asks. */
  standingApproval?: StandingApproval | undefined;
  /**
   * The chat these actions wait in. When a person's own version of an email
   * wasn't sent because the action was decided first, the strip says so and
   * shows what was approved; with this, also after it was unmounted. Keep it
   * mounted with no approvals for the notice to show.
   */
  unsentEditsScope?: string | undefined;
}
