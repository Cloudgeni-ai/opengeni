import type { SessionTurn } from "@opengeni/sdk";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  AudioLinesIcon,
  CheckIcon,
  CornerDownRightIcon,
  Loader2Icon,
  PencilIcon,
  Trash2Icon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { type ReactNode, useEffect, useState } from "react";
import type { ComposerOptimisticMessage } from "../../hooks/use-composer/operation-memory";
import type { UseTurnQueueResult } from "../../hooks/use-turn-queue";
import { cn } from "../../lib/cn";
import { StableLabel } from "../../lib/stable-label";
import { type OpenGeniText, useOpenGeniText } from "../../messages/runtime";
import {
  QUEUE_REPLACE_DRAFT_COPY,
  queueNeighborAnchors,
  queuedTurnPresentation,
} from "../../queue-presentation-model";
import { QUEUE_ITEM_CONTENT_UNAVAILABLE, queueItemContent } from "../queue-item-content";
import { StoredFileThumbnails } from "../stored-file-thumbnails";
import { type TimelineAnnotationLike, TimelineAnnotationsChip } from "../timeline-annotations";
import { Tooltip, TooltipContent, TooltipTrigger } from "../tooltip";

export function QueuePanel({
  turns,
  optimistic,
  loadError,
  mutationError,
  onRefresh,
  onClearMutationError,
  onRetryOptimistic,
  onRestoreOptimistic,
  onRemoveOptimistic,
  readOnly,
  mutationFor,
  upRecallTurnId = null,
  replaceDraftFor,
  onCancelReplace,
  onConfirmReplace,
  onEdit,
  onSteer,
  onRemove,
  onMove,
}: {
  turns: SessionTurn[];
  optimistic: ComposerOptimisticMessage[];
  loadError: Error | null;
  mutationError: Error | null;
  onRefresh: () => Promise<void>;
  onClearMutationError: () => void;
  onRetryOptimistic?: ((clientEventId: string) => void) | undefined;
  onRestoreOptimistic?: ((clientEventId: string) => void) | undefined;
  onRemoveOptimistic?: ((clientEventId: string) => void) | undefined;
  readOnly: boolean;
  mutationFor: UseTurnQueueResult["mutationFor"];
  /** The row Up in an empty composer would pull back. */
  upRecallTurnId?: string | null | undefined;
  replaceDraftFor?: string | null | undefined;
  onCancelReplace?: (() => void) | undefined;
  onConfirmReplace?: (() => void) | undefined;
  onEdit?: ((turn: SessionTurn) => void) | undefined;
  onSteer?: ((turnId: string) => void) | undefined;
  onRemove?: ((turnId: string) => void) | undefined;
  onMove?: ((turnId: string, beforeTurnId: string | null) => void) | undefined;
}) {
  const t = useOpenGeniText();
  const reduceMotion = useReducedMotion();
  const turnIdsKey = turns.map((turn) => turn.id).join(",");
  const [interactiveTurnIds, setInteractiveTurnIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  useEffect(() => {
    const visibleTurnIds = new Set(turnIdsKey ? turnIdsKey.split(",") : []);
    setInteractiveTurnIds((current) => {
      const retained = new Set([...current].filter((turnId) => visibleTurnIds.has(turnId)));
      return retained.size === current.size ? current : retained;
    });
    if (visibleTurnIds.size === 0) return;
    // An optimistic queue row and its authoritative replacement have different
    // React identities. Do not expose an actionable control during that short
    // handoff: a pointer can otherwise press the outgoing DOM node and release
    // over its replacement, producing a completed-looking click with no event.
    const timer = setTimeout(
      () => setInteractiveTurnIds((current) => new Set([...current, ...visibleTurnIds])),
      reduceMotion ? 0 : 240,
    );
    return () => clearTimeout(timer);
  }, [reduceMotion, turnIdsKey]);
  return (
    <ol
      className="flex flex-col gap-0.5"
      aria-label={t("sessionChrome.queuedPrompts")}
      data-og-session-chrome-panel="queue"
    >
      {turns.map((turn, index) => {
        const presentation = queuedTurnPresentation(t, turn);
        const voice = presentation.kind !== "prompt";
        const pending = mutationFor(turn.id);
        const settling = !interactiveTurnIds.has(turn.id);
        const { beforeUp, beforeDown } = queueNeighborAnchors(turns, index);
        const showActions = !readOnly && (onEdit || onSteer || onRemove || onMove);
        const confirmingReplace = replaceDraftFor === turn.id;
        return (
          <li
            key={turn.id}
            data-queue-turn-id={turn.id}
            tabIndex={-1}
            className="group flex flex-col gap-1 rounded-og-sm px-1.5 py-1 transition-colors hover:bg-[var(--_og-session-chrome-row-hover)] hover:og-raised"
          >
            <div className="flex items-start gap-1.5">
              {voice ? (
                <AudioLinesIcon
                  aria-hidden="true"
                  className="mt-0.5 size-3 shrink-0 text-og-accent"
                />
              ) : (
                <span className="mt-px shrink-0 font-og-mono text-[10px] leading-4 text-og-fg-subtle">
                  {index + 1}
                </span>
              )}
              <CompactQueueItemContent
                text={presentation.text}
                annotations={turn.annotations ?? []}
              />
              {showActions ? (
                <div className="flex shrink-0 items-center gap-0.5">
                  {/* Reorder, edit and delete stay on hover; Steer is always visible. */}
                  <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100 max-sm:opacity-100">
                    {onMove && turns.length > 1 ? (
                      <>
                        <IconAction
                          label={t("sessionChrome.moveQueuedPromptIndexUp", { index: index + 1 })}
                          tip={t("sessionChrome.moveUp")}
                          disabled={settling || pending !== null || index === 0}
                          onClick={() => onMove(turn.id, beforeUp)}
                        >
                          <ArrowUpIcon className="size-3" />
                        </IconAction>
                        <IconAction
                          label={t("sessionChrome.moveQueuedPromptIndexDown", { index: index + 1 })}
                          tip={t("sessionChrome.moveDown")}
                          disabled={settling || pending !== null || index >= turns.length - 1}
                          onClick={() => onMove(turn.id, beforeDown)}
                        >
                          <ArrowDownIcon className="size-3" />
                        </IconAction>
                      </>
                    ) : null}
                    {onEdit ? (
                      <IconAction
                        label={t("sessionChrome.editQueuedPromptIndex", { index: index + 1 })}
                        tip={upRecallTurnId === turn.id ? <QueueEditUpTip /> : QUEUE_EDIT_TIP(t)}
                        disabled={settling || pending !== null}
                        onClick={() => onEdit(turn)}
                      >
                        {pending === "edit" ? (
                          <Loader2Icon className="size-3 animate-og-spin" />
                        ) : (
                          <PencilIcon className="size-3" />
                        )}
                      </IconAction>
                    ) : null}
                    {onRemove ? (
                      <IconAction
                        label={t("sessionChrome.removeQueuedPromptIndex", { index: index + 1 })}
                        tip={QUEUE_DELETE_TIP(t)}
                        disabled={settling || pending !== null}
                        onClick={() => onRemove(turn.id)}
                        danger
                      >
                        {pending === "delete" ? (
                          <Loader2Icon className="size-3 animate-og-spin" />
                        ) : (
                          <Trash2Icon className="size-3" />
                        )}
                      </IconAction>
                    ) : null}
                  </div>
                  {onSteer ? (
                    <IconAction
                      label={t("sessionChrome.steerQueuedPromptIndex", { index: index + 1 })}
                      analyticsAction="steer"
                      text={t("sessionChrome.steer")}
                      tip={<QueueSteerTip />}
                      disabled={settling || pending !== null}
                      onClick={() => onSteer(turn.id)}
                    >
                      {pending === "steer" ? (
                        <Loader2Icon className="size-3 animate-og-spin" />
                      ) : (
                        <CornerDownRightIcon className="size-3" />
                      )}
                    </IconAction>
                  ) : null}
                </div>
              ) : null}
            </div>
            <StoredFileThumbnails
              className="pl-4"
              workspaceId={turn.workspaceId}
              sessionId={turn.sessionId}
              resources={turn.resources}
            />
            {confirmingReplace ? (
              <div className="rounded-og-sm border border-og-status-waiting/30 bg-og-status-waiting/10 p-2 text-og-xs text-og-fg">
                <p>{QUEUE_REPLACE_DRAFT_COPY(t).title}</p>
                <p className="mt-0.5 text-og-fg-muted">{QUEUE_REPLACE_DRAFT_COPY(t).detail}</p>
                <div className="mt-2 flex justify-end gap-1.5">
                  <button
                    type="button"
                    className="rounded-og-sm px-2 py-1 font-medium hover:bg-og-surface-3/70 focus-visible:ring-2 focus-visible:ring-og-accent/40"
                    onClick={onCancelReplace}
                  >
                    {QUEUE_REPLACE_DRAFT_COPY(t).keep}
                  </button>
                  <button
                    type="button"
                    className="rounded-og-sm border border-og-primary-border bg-og-primary text-og-primary-fg px-2 py-1 font-medium hover:bg-og-primary-hover focus-visible:ring-2 focus-visible:ring-og-accent/40"
                    onClick={onConfirmReplace}
                  >
                    {QUEUE_REPLACE_DRAFT_COPY(t).replace}
                  </button>
                </div>
              </div>
            ) : null}
          </li>
        );
      })}
      <AnimatePresence initial={false}>
        {optimistic.map((message, index) => (
          <motion.li
            key={message.clientEventId}
            aria-live="polite"
            data-optimistic-queue-message={message.clientEventId}
            initial={reduceMotion ? false : { opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={{ duration: reduceMotion ? 0 : 0.12, ease: [0.22, 1, 0.36, 1] }}
            className={cn(
              "flex min-h-6 items-center gap-1.5 rounded-og-sm px-1.5 py-1",
              message.state === "failed" ? "bg-og-danger/8 text-og-danger" : "bg-og-accent-soft/45",
            )}
          >
            <span className="shrink-0 font-og-mono text-[10px] leading-4 text-og-fg-subtle">
              {turns.length + index + 1}
            </span>
            <div className="min-w-0 flex-1">
              <CompactQueueItemContent text={message.text} annotations={message.annotations} />
              {message.state === "failed" && message.error ? (
                <p className="break-words text-og-xs">{message.error}</p>
              ) : null}
            </div>
            <span className="sr-only">
              {message.state === "failed"
                ? message.outcomeUnknown
                  ? t("sessionChrome.notConfirmed")
                  : t("sessionChrome.messageNotSent")
                : message.state === "sending"
                  ? t("sessionChrome.placingInQueue")
                  : t("sessionChrome.queued")}
            </span>
            {message.state === "failed" ? (
              <div className="flex shrink-0 items-center gap-1 text-[10px]">
                {message.retryable !== false && onRetryOptimistic ? (
                  <button
                    type="button"
                    className="rounded-og-sm px-1.5 py-1 font-medium hover:bg-og-surface-2 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
                    onClick={() => onRetryOptimistic(message.clientEventId)}
                  >
                    {t("sessionChrome.retry")}
                  </button>
                ) : null}
                {message.retryable === false &&
                message.canRestore !== false &&
                onRestoreOptimistic ? (
                  <button
                    type="button"
                    className="rounded-og-sm px-1.5 py-1 font-medium hover:bg-og-surface-2 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
                    onClick={() => onRestoreOptimistic(message.clientEventId)}
                  >
                    {t("sessionChrome.editMessage")}
                  </button>
                ) : null}
                {onRemoveOptimistic ? (
                  <button
                    type="button"
                    aria-label={t("sessionChrome.dismissUnconfirmedQueuedPrompt")}
                    className="rounded-og-sm p-1 text-og-fg-muted hover:bg-og-surface-2 hover:text-og-fg pointer-coarse:min-h-11 pointer-coarse:min-w-11"
                    onClick={() => onRemoveOptimistic(message.clientEventId)}
                  >
                    <XIcon className="size-3" />
                  </button>
                ) : null}
              </div>
            ) : message.state === "sending" ? (
              <Loader2Icon
                aria-hidden="true"
                className="size-3 shrink-0 animate-og-spin text-og-accent motion-reduce:animate-none"
              />
            ) : (
              <CheckIcon aria-hidden="true" className="size-3 shrink-0 text-og-accent" />
            )}
          </motion.li>
        ))}
      </AnimatePresence>
      {loadError ? (
        <li
          role="alert"
          className="flex items-center gap-1.5 rounded-og-sm bg-og-danger/8 px-1.5 py-1 text-og-xs text-og-danger"
        >
          <TriangleAlertIcon className="size-3 shrink-0" />
          <span className="min-w-0 flex-1">{t("sessionChrome.queueUnavailable")}</span>
          <button
            type="button"
            className="rounded-og-sm px-1.5 py-1 font-medium hover:bg-og-surface-2 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
            onClick={() => void onRefresh()}
          >
            {t("sessionChrome.retry")}
          </button>
        </li>
      ) : null}
      {mutationError ? (
        <li
          role="alert"
          className="flex items-center gap-1.5 rounded-og-sm bg-og-danger/8 px-1.5 py-1 text-og-xs text-og-danger"
        >
          <TriangleAlertIcon className="size-3 shrink-0" />
          <span className="min-w-0 flex-1">{t("sessionChrome.notConfirmedCheckTheQueue")}</span>
          <button
            type="button"
            className="rounded-og-sm px-1.5 py-1 font-medium hover:bg-og-surface-2 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
            onClick={onClearMutationError}
          >
            {t("sessionChrome.dismiss")}
          </button>
        </li>
      ) : null}
    </ol>
  );
}

function CompactQueueItemContent({
  text,
  annotations,
}: {
  text: string;
  annotations: readonly TimelineAnnotationLike[];
}) {
  const t = useOpenGeniText();
  const content = queueItemContent(text, annotations.length);
  return (
    <div className="flex min-w-0 flex-1 items-center gap-1.5">
      {content === "text" ? (
        <p className="min-w-0 flex-1 truncate text-og-xs leading-4 text-og-fg">{text}</p>
      ) : content === "unavailable" ? (
        <p className="min-w-0 flex-1 truncate text-og-xs leading-4 text-og-fg-muted italic">
          {QUEUE_ITEM_CONTENT_UNAVAILABLE(t)}
        </p>
      ) : null}
      {annotations.length > 0 ? (
        <TimelineAnnotationsChip annotations={annotations} className="shrink-0" compact />
      ) : null}
    </div>
  );
}

export function QueueSteerTip({ several = false }: { several?: boolean } = {}) {
  const t = useOpenGeniText();
  return (
    <span className="flex flex-col gap-0.5 text-left">
      <span className="font-medium">{t("sessionChrome.steer")}</span>
      <span className="opacity-80">
        {t(several ? "sessionChrome.steerAllTip" : "sessionChrome.steerTip")}
      </span>
    </span>
  );
}

const QUEUE_EDIT_TIP = (t: OpenGeniText) => t("sessionChrome.editInComposer");

/** The row Up would recall: same tip plus the key, muted. */
function QueueEditUpTip() {
  const t = useOpenGeniText();
  return (
    <span className="inline-flex items-center gap-1.5" data-testid="session-chrome-queue-up-hint">
      {QUEUE_EDIT_TIP(t)}
      <kbd aria-label={t("sessionChrome.upArrowKey")} className="font-og-sans opacity-60">
        ↑
      </kbd>
    </span>
  );
}

const QUEUE_DELETE_TIP = (t: OpenGeniText) => t("sessionChrome.deleteThisQueuedPrompt");

export function IconAction({
  text,
  label,
  analyticsAction,
  tip,
  onClick,
  disabled,
  danger,
  children,
}: {
  label: string;
  /** Stable, content-free control label a host's product analytics may read. */
  analyticsAction?: "steer";
  text?: string;
  tip: ReactNode;
  onClick: () => void;
  disabled?: boolean;
  danger?: boolean;
  children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={label}
          data-analytics-action={analyticsAction}
          disabled={disabled}
          onClick={onClick}
          className={cn(
            "inline-flex size-6 items-center justify-center rounded-og-sm outline-hidden transition-colors",
            "hover:bg-og-surface-2 hover:text-og-fg focus-visible:ring-2 focus-visible:ring-og-accent/40",
            "disabled:pointer-events-none disabled:opacity-40 pointer-coarse:size-9",
            text ? "text-og-fg" : "text-og-fg-subtle",
            text && "w-auto gap-1 px-1.5 text-og-xs pointer-coarse:w-auto",
            danger && "hover:text-og-danger",
          )}
        >
          {children}
          {text ? <StableLabel>{text}</StableLabel> : null}
        </button>
      </TooltipTrigger>
      <TooltipContent side="top">{tip}</TooltipContent>
    </Tooltip>
  );
}
