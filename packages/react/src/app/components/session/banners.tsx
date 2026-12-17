import { AlertTriangleIcon, ArrowLeftIcon, TerminalIcon } from "lucide-react";
import { UserMessageBody as CollapsibleUserMessageBody } from "../../../components/user-message-body";
import type { UserMessageItem } from "../../../timeline";
import type { TimelineSearchTarget } from "../../../components/timeline-search";
import { MarkdownText } from "../markdown";
import { Button } from "../../../ui/button";
import { formatTimestamp } from "../../lib/format";
import type { Session } from "../../types";
import { MessageRepositoryChips } from "./message-resource-placeholders";

export function TerminalSessionBanner(props: { session: Session; onNewSession: () => void }) {
  return (
    <div className="mb-4 flex flex-col gap-3 rounded-og-lg border border-og-status-cancelled/30 bg-og-status-cancelled/10 p-3 text-og-status-cancelled sm:flex-row sm:items-center sm:justify-between">
      <div className="flex min-w-0 gap-2.5">
        <AlertTriangleIcon className="mt-0.5 size-4 shrink-0 text-og-status-cancelled" />
        <div className="min-w-0">
          <div className="text-sm font-medium">
            This session was cancelled and cannot be continued.
          </div>
          <div className="mt-1 text-xs text-og-fg-muted">
            Started {formatTimestamp(props.session.createdAt)}.
          </div>
        </div>
      </div>
      <Button
        type="button"
        size="sm"
        variant="outline"
        onClick={props.onNewSession}
        className="shrink-0"
      >
        <ArrowLeftIcon className="size-3.5" />
        Back to sessions
      </Button>
    </div>
  );
}

export function TerminalSessionArchive(props: { session: Session; eventCount: number }) {
  return (
    <div className="grid min-h-[18rem] place-items-center rounded-og-lg border border-dashed border-og-border px-4 py-10 text-center">
      <div className="max-w-md">
        <div className="mx-auto mb-3 flex size-10 items-center justify-center rounded-og-md bg-og-surface-2 text-og-fg-muted">
          <TerminalIcon className="size-4" />
        </div>
        <div className="text-sm font-medium">Cancelled session (read-only)</div>
        <p className="mt-1 text-xs leading-5 text-og-fg-muted">
          This is a saved event log from {formatTimestamp(props.session.createdAt)}, not a current
          run. Sanitized debug metadata is available in the inspector.
        </p>
        <div className="mt-3 text-og-2xs uppercase tracking-wide text-og-fg-subtle">
          {props.eventCount} timeline item{props.eventCount === 1 ? "" : "s"}
        </div>
      </div>
    </div>
  );
}

/**
 * Repository chips + markdown body inside the user bubble. The timeline shows
 * the message's attached files above the bubble, and the shared timeline row
 * draws a spoken message's voice marker and the context it sent.
 */
export function UserMessageBody({
  item,
  searchTarget,
}: {
  item: UserMessageItem;
  searchTarget?: TimelineSearchTarget | null | undefined;
}) {
  return (
    <div data-testid="timeline-user">
      {item.resources.some((resource) => resource.kind === "repository") ? (
        <div className="mb-2 flex flex-wrap gap-1.5">
          <MessageRepositoryChips resources={item.resources} />
        </div>
      ) : null}

      <CollapsibleUserMessageBody messageId={item.id} text={item.text}>
        <MarkdownText text={item.text} compact softLineBreaks searchTarget={searchTarget} />
      </CollapsibleUserMessageBody>
    </div>
  );
}
