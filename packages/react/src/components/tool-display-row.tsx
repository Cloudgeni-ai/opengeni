import { Component, type ErrorInfo, type ReactNode } from "react";
import { useOpenGeniText } from "../messages/runtime";
import {
  resolveToolDisplay,
  toolDisplayNoticeText,
  useToolDisplayHost,
  type ToolResultDisplayFallback,
} from "../tool-display-model";
import type { ToolDisplayItem } from "../timeline/types";

/**
 * A tool result's display block in the answer: the host's registered
 * component, else the tool's fallback link. The timeline leaves out a display
 * that would draw nothing, so this never lays out an empty box.
 */
export function ToolDisplayRow({ item }: { item: ToolDisplayItem }) {
  const t = useOpenGeniText();
  const host = useToolDisplayHost();
  const presentation = resolveToolDisplay(item, host?.components);
  if (!presentation) return null;
  if (presentation.kind === "link") {
    return (
      <div data-og-tool-display="link" className="min-w-0">
        <FallbackLink fallback={presentation.fallback} />
      </div>
    );
  }
  if (presentation.kind === "refused") {
    return (
      <div data-og-tool-display="refused" className="flex min-w-0 flex-col gap-1">
        {presentation.fallback ? <FallbackLink fallback={presentation.fallback} /> : null}
        <p role="note" className="text-og-sm text-og-fg-muted [overflow-wrap:anywhere]">
          {toolDisplayNoticeText(t, { refusal: presentation.refusal })}
        </p>
      </div>
    );
  }
  const { Component: HostComponent, display } = presentation;
  const readOnly = host?.readOnly === true || !host?.send;
  return (
    <div
      data-og-tool-display="component"
      data-og-tool-display-component={display.component}
      className="min-w-0"
    >
      <ToolDisplayBoundary
        resetKey={`${item.id}:${display.component}`}
        fallback={
          <div className="flex min-w-0 flex-col gap-1">
            {display.fallback ? <FallbackLink fallback={display.fallback} /> : null}
            <p role="note" className="text-og-sm text-og-fg-muted [overflow-wrap:anywhere]">
              {toolDisplayNoticeText(t, { failedComponent: display.component })}
            </p>
          </div>
        }
      >
        <HostComponent
          props={display.props}
          component={display.component}
          callId={item.callId}
          send={readOnly ? undefined : host?.send}
          readOnly={readOnly}
        />
      </ToolDisplayBoundary>
    </div>
  );
}

function FallbackLink({ fallback }: { fallback: ToolResultDisplayFallback }) {
  return (
    <a
      href={fallback.url}
      target="_blank"
      rel="noopener noreferrer"
      className="break-words text-og-base font-medium og-link"
    >
      {fallback.label}
    </a>
  );
}

type BoundaryState = { failed: boolean; resetKey: string };

/** One host component failing draws its fallback, never a broken chat. */
class ToolDisplayBoundary extends Component<
  { resetKey: string; fallback: ReactNode; children: ReactNode },
  BoundaryState
> {
  state: BoundaryState = { failed: false, resetKey: this.props.resetKey };

  static getDerivedStateFromError(): Partial<BoundaryState> {
    return { failed: true };
  }

  static getDerivedStateFromProps(
    props: { resetKey: string },
    state: BoundaryState,
  ): Partial<BoundaryState> | null {
    return props.resetKey !== state.resetKey ? { failed: false, resetKey: props.resetKey } : null;
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.error("Tool result display failed to render", error, info.componentStack);
  }

  render(): ReactNode {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}
