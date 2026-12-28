import type { ReactNode } from "react";
import { useErrorMessage } from "../lib/error-message";
import { useOpenGeniText } from "../messages/runtime";
import {
  useToolReviewPartsState,
  type ToolReviewParts as Parts,
  type ToolReviewPartsOptions,
} from "../tool-review-parts-model";
import { ToolReviewBody } from "./tool-action-review";

export type { ToolReviewPartsAction, ToolReviewPartsOptions } from "../tool-review-parts-model";
export type ToolReviewParts = Parts<ReactNode>;

/**
 * One approval's title, content and buttons, for a host that draws the card
 * around them itself. The content is what `ToolActionReviewCard` shows between
 * its title and its buttons, with the email's fields while the person edits.
 * Editing is offered when the server allows it (`review.editable`), and what
 * they wrote stays when a decision fails, is undone or the card is remounted.
 */
export function useToolReviewParts({
  onViewDetails,
  ...options
}: ToolReviewPartsOptions & {
  onViewDetails?: ((path: string) => void) | undefined;
}): ToolReviewParts {
  const t = useOpenGeniText();
  const formatError = useErrorMessage();
  const state = useToolReviewPartsState(options);
  return {
    title: state.review.title,
    accountLabel: state.review.accountLabel,
    editing: state.edit?.editing ?? false,
    actions: state.actions,
    content: (
      <div className="min-w-0 text-og-fg" data-og-review-parts={state.review.id}>
        <ToolReviewBody
          review={state.review}
          edit={state.edit}
          busy={state.busy}
          canApprove={state.canApprove}
          actionable={state.actionable}
          notice={state.notice}
          onViewDetails={onViewDetails}
        />
        {onViewDetails && state.review.detailsAvailable ? (
          <button
            type="button"
            className="mt-2 inline-flex min-h-8 items-center rounded-og-sm text-og-sm text-og-fg-muted underline decoration-og-border-strong underline-offset-4 hover:text-og-fg hover:decoration-current [@media(pointer:coarse)]:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent/40"
            data-review-path=""
            onClick={() => onViewDetails("")}
          >
            {t("toolActionReview.details")}
          </button>
        ) : null}
        {state.failure ? (
          <p role="alert" className="m-0 mt-3 text-og-sm leading-relaxed text-og-status-failed">
            {t(
              state.failure.decision === "approve"
                ? "approvalSurface.couldntSendApproval"
                : "approvalSurface.couldntSendDecline",
              { error: formatError(state.failure.cause) },
            )}
          </p>
        ) : null}
      </div>
    ),
  };
}
