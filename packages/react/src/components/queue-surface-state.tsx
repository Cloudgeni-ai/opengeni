import { Loader2Icon, RotateCwIcon } from "lucide-react";

import type { UseTurnQueueResult } from "../hooks/use-turn-queue";
import { useErrorMessage } from "../lib/error-message";
import { useOpenGeniText } from "../messages/runtime";

type QueueStateProps = {
  queue: UseTurnQueueResult;
};

export function EmptyQueueStateSurface({ queue }: QueueStateProps) {
  const hasError = Boolean(queue.error || queue.mutationError);
  return (
    <div
      className="og-root mx-auto mb-2 w-full max-w-3xl shrink-0 px-4 sm:px-6"
      data-testid="queue-surface"
    >
      <div className="overflow-hidden rounded-og-lg border border-og-border bg-og-surface-1/80 shadow-og-tw-sm">
        {queue.stoppingPreviousAttempt ? (
          <QueueStoppingStatus queue={queue} dividerAfter={hasError} />
        ) : null}
        {hasError ? <QueueErrorAlert queue={queue} /> : null}
      </div>
    </div>
  );
}

export function QueueStoppingStatus({
  queue,
  dividerAfter = false,
}: QueueStateProps & { dividerAfter?: boolean }) {
  const t = useOpenGeniText();
  return (
    <div
      role="status"
      aria-live="polite"
      className={`flex min-h-11 items-center gap-2.5 bg-og-status-waiting/[0.07] px-3 py-2 text-og-control text-og-fg ${
        dividerAfter ? "border-b border-og-status-waiting/20" : ""
      }`}
      data-testid="stopping-previous-attempt"
    >
      <Loader2Icon
        aria-hidden="true"
        className="size-3.5 shrink-0 animate-og-tw-spin text-og-status-waiting motion-reduce:animate-none"
      />
      <span className="min-w-0">
        <span className="font-medium">
          {queue.effectiveControl?.state === "paused"
            ? t("queueSurfaceState.stoppingCurrentAttempt")
            : t("queueSurfaceState.stoppingPreviousAttempt")}
        </span>{" "}
        <span className="text-og-fg-muted">
          {queue.effectiveControl?.state === "paused"
            ? t("queueSurfaceState.queuedWorkStaysSavedUntil")
            : t("queueSurfaceState.queuedWorkIsSavedAnd")}
        </span>
      </span>
    </div>
  );
}

export function QueueErrorAlert({
  queue,
  dividerBefore = false,
}: QueueStateProps & { dividerBefore?: boolean }) {
  const t = useOpenGeniText();
  const formatError = useErrorMessage();
  return (
    <div className={`${dividerBefore ? "border-t border-og-border" : ""} p-2`}>
      <div
        role="alert"
        className="flex min-w-0 max-w-full flex-wrap items-start gap-2 rounded-og-md bg-og-status-failed/10 px-2 py-1.5 text-og-control text-og-status-failed"
      >
        <span
          role="region"
          aria-label={t("queueSurfaceState.queueErrorDetails")}
          tabIndex={0}
          className="max-h-[min(5rem,20dvh)] min-w-0 max-w-full flex-[1_1_5rem] overflow-auto overscroll-contain whitespace-pre-wrap rounded-og-sm outline-hidden [overflow-wrap:anywhere] [unicode-bidi:plaintext] focus-visible:ring-2 focus-visible:ring-og-accent/40"
          data-testid="queue-error-message"
          dir="auto"
        >
          {formatError(queue.mutationError ?? queue.error)}
        </span>
        <button
          type="button"
          onClick={() => {
            queue.clearMutationError();
            void queue.refresh();
          }}
          aria-label={t("queueSurfaceState.dismissQueueErrorAndRetry")}
          title={t("queueSurfaceState.retryLoadingTheQueue")}
          className="ms-auto inline-flex size-7 shrink-0 items-center justify-center self-start rounded-og-md outline-hidden transition-colors hover:bg-og-surface-3 focus-visible:ring-2 focus-visible:ring-og-accent/40 motion-reduce:transition-none pointer-coarse:size-[44px]"
        >
          <RotateCwIcon className="size-3.5" />
        </button>
      </div>
    </div>
  );
}
