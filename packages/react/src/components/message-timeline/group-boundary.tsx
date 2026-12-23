import { TriangleAlertIcon } from "lucide-react";
import { Component, type ReactNode } from "react";
import { isChunkLoadError } from "../../lib/chunk-load-error";
import { useOpenGeniText } from "../../messages/runtime";
import { LoadFailureNotice } from "../load-failure-notice";

type TimelineGroupRenderBoundaryProps = {
  children: ReactNode;
  resetKeys: readonly unknown[];
};

type TimelineGroupRenderBoundaryState = {
  failed: boolean;
  /** The item's code failed to download; only a reload helps. */
  notLoaded: boolean;
  resetKeys: readonly unknown[];
};

function timelineRenderResetKeysChanged(
  previous: readonly unknown[],
  next: readonly unknown[],
): boolean {
  return (
    previous.length !== next.length || previous.some((key, index) => !Object.is(key, next[index]))
  );
}

/**
 * A malformed historical payload or consumer renderer must not take down the
 * entire conversation. Keep the boundary outside the row component so React
 * can replace an invalid element type (error #130) with a bounded fallback.
 */
function TimelineGroupRenderError() {
  const t = useOpenGeniText();
  return (
    <div
      data-testid="timeline-group-render-error"
      role="status"
      className="flex items-start gap-2 rounded-og-lg border border-og-border bg-og-surface-2 px-3 py-2 text-og-menu text-og-fg-muted"
    >
      <TriangleAlertIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
      <div>
        <p className="font-medium text-og-fg">{t("messageTimeline.timelineItemUnavailable")}</p>
        <p>{t("messageTimeline.timelineItemUnavailableDetail")}</p>
      </div>
    </div>
  );
}

export class TimelineGroupRenderBoundary extends Component<
  TimelineGroupRenderBoundaryProps,
  TimelineGroupRenderBoundaryState
> {
  state: TimelineGroupRenderBoundaryState = {
    failed: false,
    notLoaded: false,
    resetKeys: this.props.resetKeys,
  };

  static getDerivedStateFromError(error: unknown): Partial<TimelineGroupRenderBoundaryState> {
    return { failed: true, notLoaded: isChunkLoadError(error) };
  }

  static getDerivedStateFromProps(
    props: TimelineGroupRenderBoundaryProps,
    state: TimelineGroupRenderBoundaryState,
  ): Partial<TimelineGroupRenderBoundaryState> | null {
    if (timelineRenderResetKeysChanged(state.resetKeys, props.resetKeys)) {
      return { failed: false, notLoaded: false, resetKeys: props.resetKeys };
    }
    return null;
  }

  render(): ReactNode {
    if (this.state.failed) {
      return this.state.notLoaded ? <LoadFailureNotice /> : <TimelineGroupRenderError />;
    }
    return this.props.children;
  }
}
