import type { ResourceRef } from "@opengeni/sdk";
import { AudioLinesIcon, ClockIcon, FolderGit2Icon, TriangleAlertIcon } from "lucide-react";
import { type ReactNode, useContext } from "react";
import { cn } from "../../lib/cn";
import { formatClockTime } from "../../lib/clock-time";
import { useOpenGeniText } from "../../messages/runtime";
import type { AgentMessageItem, UserMessageItem } from "../../timeline";
import { annotationQuoteText } from "../../timeline/annotation-model";
import { useEntranceAnimation } from "../../timeline/entrance";
import { displayedUserMessageText } from "../../timeline/file-only-message";
import { MessageSenderSlot } from "../../timeline/message-sender";
import { CopyHoverFrame } from "../copy-button";
import { LazyPart } from "../lazy-part";
import { Markdown } from "../markdown";
import { MessageAttachments } from "../message-attachments";
import { TimelineAnnotationCards } from "../timeline-annotations";
import { UserMessageBody } from "../user-message-body";
import { MESSAGE_BUBBLE_CLASS } from "./chrome";
import { LatestAgentMessageContext, MessageRepositoriesVisibleContext } from "./contexts";

/** Hover-reveal clock beside the copy control (sent / finished). */
export function MessageFooterTime({ occurredAt }: { occurredAt: string }) {
  const t = useOpenGeniText();
  return (
    <time
      dateTime={occurredAt}
      className={cn(
        "shrink-0 tabular-nums text-og-xs text-og-fg-subtle",
        "opacity-0 transition-opacity duration-150",
        "group-hover/copy:opacity-100 group-focus-within/copy:opacity-100 pointer-coarse:opacity-100",
      )}
    >
      {formatClockTime(t, occurredAt)}
    </time>
  );
}

/**
 * Marks a message the person spoke in a realtime voice call (or the call's
 * closing handoff), so a reader can tell it apart from a typed one. It sits
 * outside the message text, so a host's own text renderer keeps it.
 */
function UserMessageVoiceMarker({
  kind,
}: {
  kind: NonNullable<UserMessageItem["presentation"]>["kind"];
}) {
  const t = useOpenGeniText();
  return (
    <div
      data-og-user-message-voice={kind}
      className="mb-1.5 inline-flex items-center gap-1 text-og-xs font-medium text-og-fg-muted"
    >
      <AudioLinesIcon aria-hidden="true" className="size-3.5" />
      {kind === "realtime_voice_handoff"
        ? t("messageTimeline.voiceHandoff")
        : t("messageTimeline.voiceRequest")}
    </div>
  );
}

/** The full context a voice call sent with the message, closed until asked for. */
function UserMessageVoiceContext({ context }: { context: string }) {
  const t = useOpenGeniText();
  return (
    <details
      data-og-user-message-voice-context=""
      className="group mt-2 border-t border-og-border/60 pt-1.5 text-og-xs text-og-fg-muted"
    >
      <summary className="cursor-pointer select-none list-none hover:text-og-fg [&::-webkit-details-marker]:hidden">
        {t("messageTimeline.voiceContextSent")}
      </summary>
      <pre className="mt-2 max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-og-sm bg-og-fg/5 p-2 font-og-mono text-og-xs leading-relaxed text-og-fg-muted">
        {context}
      </pre>
    </details>
  );
}

/** `owner/name` for a repository a message attached, from its clone URL. */
function attachedRepositoryName(uri: string): string {
  try {
    const url = new URL(uri);
    const path = url.pathname.replace(/^\/+/u, "").replace(/\.git$/u, "");
    return url.hostname === "github.com" || url.hostname === "www.github.com"
      ? path
      : `${url.hostname}/${path}`;
  } catch {
    return uri;
  }
}

/**
 * The repositories a message attached to the chat (picked in the composer or
 * named in its text), so the person sees what the agent was given with it.
 */
function MessageRepositories({ resources }: { resources: readonly ResourceRef[] }) {
  const t = useOpenGeniText();
  const visible = useContext(MessageRepositoriesVisibleContext);
  // One chip per repository, however often the message carries it.
  const names = [
    ...new Set(
      resources.flatMap((resource) =>
        resource.kind === "repository" ? [attachedRepositoryName(resource.uri)] : [],
      ),
    ),
  ];
  if (!visible || names.length === 0) return null;
  return (
    <ul
      data-og-message-repositories=""
      className="m-0 flex max-w-full list-none flex-wrap justify-end gap-1.5 p-0"
    >
      {names.map((name) => (
        <li
          key={name}
          title={t("messageTimeline.attachedRepository", { repository: name })}
          className="inline-flex h-7 max-w-full min-w-0 items-center gap-1.5 rounded-og-md border border-og-border bg-og-surface-2 px-2 text-og-xs text-og-fg-muted"
        >
          <FolderGit2Icon aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="sr-only">
            {t("messageTimeline.attachedRepository", { repository: name })}
          </span>
          <span aria-hidden="true" className="truncate">
            {name}
          </span>
        </li>
      ))}
    </ul>
  );
}

export function UserMessageRow({
  item,
  renderMessageActions,
  renderMessageText,
}: {
  item: UserMessageItem;
  renderMessageActions?: ((item: AgentMessageItem | UserMessageItem) => ReactNode) | undefined;
  renderMessageText?:
    | ((text: string, item: AgentMessageItem | UserMessageItem) => ReactNode)
    | undefined;
}) {
  const t = useOpenGeniText();
  const enter = useEntranceAnimation();
  const deliveryFailed = item.delivery?.state === "failed";
  // Under the composer's offline queue: why a message is not sent yet.
  const waiting = item.delivery?.state === "sending" ? item.delivery.waiting : undefined;
  const resources = item.resources ?? [];
  // A send with only attachments carries a stand-in for the agent; show none.
  const text = displayedUserMessageText(t, item);
  const hasBubble = Boolean(text || (item.annotations?.length ?? 0) > 0 || item.presentation);
  return (
    <div className={cn(enter && "animate-og-enter", "flex justify-end")}>
      <div className="flex max-w-[85%] min-w-0 flex-col items-end gap-1">
        <MessageSenderSlot item={item} />
        {item.answersCard ? (
          <p className="m-0 max-w-full truncate px-1 text-og-xs text-og-fg-subtle">
            {t("timeline.decisionCard.answersCard", { title: item.answersCard })}
          </p>
        ) : null}
        {resources.some((resource) => resource.kind === "file") ? (
          <MessageAttachments resources={resources} className="justify-end" />
        ) : null}
        <MessageRepositories resources={resources} />
        <CopyHoverFrame
          copyText={
            text ||
            (item.annotations ?? [])
              .map((annotation) => `${annotationQuoteText(annotation)}\n${annotation.note}`)
              .join("\n\n")
          }
          label={t("messageTimeline.copyMessage")}
          className="w-fit max-w-full min-w-0"
          touchActions="tap"
          trailing={
            <>
              {renderMessageActions ? (
                <LazyPart onLoadFailure="hide">{renderMessageActions(item)}</LazyPart>
              ) : null}
              <MessageFooterTime occurredAt={item.occurredAt} />
            </>
          }
        >
          {hasBubble ? (
            <div className={MESSAGE_BUBBLE_CLASS}>
              {item.presentation ? <UserMessageVoiceMarker kind={item.presentation.kind} /> : null}
              {text ? (
                <div
                  data-og-search-item={item.id}
                  data-og-annotation-source-key={item.annotationSource?.eventId}
                >
                  {renderMessageText ? (
                    renderMessageText(text, item)
                  ) : (
                    <UserMessageBody messageId={item.id} text={text}>
                      <Markdown softLineBreaks>{text}</Markdown>
                    </UserMessageBody>
                  )}
                </div>
              ) : null}
              {(item.annotations?.length ?? 0) > 0 ? (
                <TimelineAnnotationCards
                  annotations={item.annotations ?? []}
                  className={text ? "mt-2" : undefined}
                />
              ) : null}
              {item.presentation ? (
                <UserMessageVoiceContext context={item.presentation.context} />
              ) : null}
            </div>
          ) : null}
        </CopyHoverFrame>
        {deliveryFailed ? (
          <div
            role="status"
            className="flex max-w-full flex-col items-end gap-1 px-1 text-og-xs text-og-status-failed"
          >
            <span className="flex min-w-0 items-start gap-1">
              <TriangleAlertIcon className="size-3.5 shrink-0" aria-hidden="true" />
              <span className="min-w-0 break-words">
                {item.delivery?.error || t("messageTimeline.messageNotSent")}
              </span>
            </span>
            <div className="flex flex-wrap items-center justify-end gap-2">
              {item.delivery?.onEdit ? (
                <button
                  type="button"
                  className="font-medium text-og-status-failed underline decoration-og-status-failed/50 underline-offset-2 hover:text-og-fg"
                  onClick={item.delivery.onEdit}
                >
                  {t("messageTimeline.editMessage")}
                </button>
              ) : null}
              {item.delivery?.onRetry ? (
                <button
                  type="button"
                  className="font-medium text-og-status-failed underline decoration-og-status-failed/50 underline-offset-2 hover:text-og-fg"
                  onClick={item.delivery.onRetry}
                >
                  {t("messageTimeline.retry")}
                </button>
              ) : null}
              {item.delivery?.onRemove ? (
                <button
                  type="button"
                  className="font-medium text-og-fg-subtle underline decoration-og-border underline-offset-2 hover:text-og-fg"
                  onClick={item.delivery.onRemove}
                >
                  {t("messageTimeline.remove")}
                </button>
              ) : null}
            </div>
          </div>
        ) : waiting ? (
          <div
            role="status"
            className="flex max-w-full flex-wrap items-center justify-end gap-x-2 gap-y-1 px-1 text-og-xs text-og-fg-subtle"
          >
            <span className="flex min-w-0 items-center gap-1">
              <ClockIcon className="size-3.5 shrink-0" aria-hidden="true" />
              <span className="min-w-0 break-words">
                {waiting === "connection"
                  ? t("messageTimeline.waitingForConnection")
                  : t("messageTimeline.waitingToSend")}
              </span>
            </span>
            {item.delivery?.onRemove ? (
              <button
                type="button"
                className="font-medium text-og-fg-subtle underline decoration-og-border underline-offset-2 hover:text-og-fg"
                onClick={item.delivery.onRemove}
              >
                {t("messageTimeline.remove")}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function AgentMessageRow({
  item,
  renderMessageActions,
  renderMessageText,
}: {
  item: AgentMessageItem;
  renderMessageActions?: ((item: AgentMessageItem | UserMessageItem) => ReactNode) | undefined;
  renderMessageText?:
    | ((text: string, item: AgentMessageItem | UserMessageItem) => ReactNode)
    | undefined;
}) {
  const t = useOpenGeniText();
  const enter = useEntranceAnimation();
  const isLatestReply = useContext(LatestAgentMessageContext) === item.id;
  // No streaming caret: it fought the trailing block layout (inline ↔ block)
  // and snapped on exit. Live text carries the stream via tip ink.
  const body = renderMessageText ? (
    renderMessageText(item.text, item)
  ) : (
    <Markdown softLineBreaks streaming={item.streaming}>
      {item.text}
    </Markdown>
  );
  // While streaming, copy is still useful (current text) but keep chrome calm —
  // stamp only after the message finishes (occurredAt tracks completion).
  return (
    <CopyHoverFrame
      copyText={item.text}
      label={t("messageTimeline.copyMessage")}
      align="start"
      touchActions={isLatestReply ? "always" : "tap"}
      className={cn(enter && "animate-og-enter", "min-w-0 text-og-md leading-7 text-og-fg")}
      trailing={
        item.streaming ? null : (
          <>
            {renderMessageActions ? (
              <LazyPart onLoadFailure="hide">{renderMessageActions(item)}</LazyPart>
            ) : null}
            <MessageFooterTime occurredAt={item.occurredAt} />
          </>
        )
      }
    >
      <div
        data-og-wide-table-message=""
        data-og-search-item={item.id}
        data-og-annotation-source-key={item.annotationSource?.eventId}
      >
        {body}
      </div>
    </CopyHoverFrame>
  );
}
