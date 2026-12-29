import { MailXIcon } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { copyTextToClipboard } from "../lib/clipboard";
import { cn } from "../lib/cn";
import { useOpenGeniText } from "../messages/runtime";
import { toolActionTitleInWords, wordedToolActionReview } from "../tool-action-wording";
import {
  approvedInstead,
  dismissUnsentToolReview,
  unsentToolReviewCopyText,
  unsentToolReviewText,
  useUnsentToolReviews,
  type ToolReviewUnsent,
} from "../tool-review-unsent-model";
import { DecisionActions, DecisionButton } from "./decision-card";
import { ToolReviewBody, ToolReviewFrame } from "./tool-action-review";

/**
 * Says that a person's own version of an email wasn't sent, and shows the one
 * that was. The card they pressed is gone by then, so this stands on its own.
 */
export function UnsentToolReviewNotices({
  scope,
  waiting,
  className,
}: {
  /** The chat whose notices these are; every one without it. */
  scope?: string | undefined;
  /** Ids of the actions whose cards still show. */
  waiting?: readonly string[] | undefined;
  className?: string | undefined;
}) {
  const entries = useUnsentToolReviews({ scope, waiting });
  if (entries.length === 0) return null;
  return (
    <div
      className={cn(
        "og-root box-border flex w-full min-w-0 shrink-0 flex-col gap-2 py-2",
        className,
      )}
      data-og-unsent-reviews=""
    >
      {entries.map((entry) => (
        <UnsentNotice key={entry.id} entry={entry} />
      ))}
    </div>
  );
}

/** One of them, for a place that shows one thing at a time. */
export function UnsentNotice({
  entry,
  onDismiss,
}: {
  entry: ToolReviewUnsent;
  onDismiss?: (() => void) | undefined;
}) {
  const t = useOpenGeniText();
  const { title, line } = unsentToolReviewText(t, entry);
  const approved = useMemo(() => {
    const review = approvedInstead(entry);
    return review ? wordedToolActionReview(review, t) : null;
  }, [entry, t]);
  const mine = unsentToolReviewCopyText(t, entry);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(timer);
  }, [copied]);
  const action =
    entry.review && toolActionTitleInWords(t, entry.review.toolName, entry.review.title);
  return (
    <ToolReviewFrame
      tone="muted"
      icon={<MailXIcon className="size-4" aria-hidden="true" />}
      eyebrow={action}
      title={title}
      subtitle={entry.review?.accountLabel}
      data-og-unsent-review={entry.id}
      footer={
        <DecisionActions pair>
          {mine ? (
            <DecisionButton
              onClick={async () => {
                if (await copyTextToClipboard(mine)) setCopied(true);
              }}
            >
              <span aria-live="polite">
                {copied ? t("copyButton.copied") : t("toolActionReview.unsent.copyMine")}
              </span>
            </DecisionButton>
          ) : null}
          <DecisionButton onClick={onDismiss ?? (() => dismissUnsentToolReview(entry.id))}>
            {t("toolActionReview.edit.dismiss")}
          </DecisionButton>
        </DecisionActions>
      }
    >
      <p role="alert" className="m-0 text-og-sm leading-relaxed text-og-fg">
        <span className="sr-only">{title} </span>
        {line}
      </p>
      {approved ? (
        <div className="mt-3">
          <ToolReviewBody
            review={approved}
            edit={null}
            busy={false}
            canApprove={false}
            actionable={false}
          />
        </div>
      ) : null}
    </ToolReviewFrame>
  );
}
