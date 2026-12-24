// The inbox's one row and list, shared by chat items and billing notices so
// every section reads the same.
import type { InboxEntry } from "@opengeni/sdk";
import {
  BellIcon,
  BellRingIcon,
  CirclePauseIcon,
  MessageCircleQuestionIcon,
  MessageSquareTextIcon,
  MoreHorizontalIcon,
  ShieldCheckIcon,
  XIcon,
} from "lucide-react";
import { useLayoutEffect, useRef, useState, type ReactNode, type Ref } from "react";

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@opengeni/react/ui/dropdown-menu";
import { LogoTile } from "@opengeni/react/ui/logo-tile";
import { RelativeTime } from "@opengeni/react/ui/relative-time";
import { cn } from "@opengeni/react/app/lib/utils";

export function KindIcon({ item }: { item: InboxEntry }) {
  // An MCP server's question is an approval of its call, but reads as a question.
  if (item.kind === "question" || (item.kind === "approval" && item.serverQuestion)) {
    return <MessageCircleQuestionIcon />;
  }
  if (item.kind === "approval") return <ShieldCheckIcon />;
  if (item.kind === "goal_paused") return <CirclePauseIcon />;
  if (item.kind === "reply") return <MessageSquareTextIcon />;
  return item.urgency === "time_sensitive" ? (
    <BellRingIcon className="text-status-waiting" />
  ) : (
    <BellIcon />
  );
}

/*
 * Inbox rows are messages, not resources: the question or the agent's note is
 * the content, so the title wraps to two lines and the note to two more instead
 * of truncating to one; the whole note is one "More" away. Otherwise they
 * match the flush resource list: the same tile, hairlines inset to the text,
 * 10px hover wash and one row target.
 */
export function InboxList({ label, children }: { label: string; children: ReactNode }) {
  return (
    <ul
      aria-label={label}
      className={cn(
        "-mx-3 my-0 flex min-w-0 list-none flex-col p-0",
        "[&>li+li]:before:pointer-events-none [&>li+li]:before:absolute [&>li+li]:before:inset-x-3 [&>li+li]:before:top-0 [&>li+li]:before:h-px [&>li+li]:before:bg-border [&>li+li]:before:content-['']",
      )}
    >
      {children}
    </ul>
  );
}

/** One inbox row. */
export function InboxRow(props: {
  rowRef?: Ref<HTMLLIElement>;
  icon: ReactNode;
  unread: boolean;
  title: string;
  subtitle?: string;
  /** Two lines at most. */
  body?: ReactNode;
  /**
   * The whole note in place of `body`, behind a quiet "More" at the end of
   * the meta line. Offered when `body` is cut, or always when `full` adds
   * something `body` can't show (an agent's facts, or a link).
   */
  full?: { content: ReactNode; addsMore: boolean; onOpen?: (() => void) | undefined };
  /** What the person needs to know before deciding, always shown whole. */
  details?: ReactNode;
  meta: string[];
  when: string;
  actions?: ReactNode;
  /** More actions; left out when the row's open and dismiss cover them all. */
  menu?: ReactNode;
  /** One-click removal, always shown so it works without hover and on touch. */
  dismiss?: { label: string; pending: boolean; onDismiss: () => void };
  onOpen: () => void;
  /** What opening the row does, for assistive technology. */
  openLabel?: string;
  /** False when the row opens nothing (another member's private session). */
  canOpen?: boolean;
}) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [cut, setCut] = useState(false);
  const full = props.full;
  const hasFull = Boolean(full);
  useLayoutEffect(() => {
    const node = bodyRef.current;
    if (!hasFull || !node || open) return;
    const measure = () => setCut(node.scrollHeight > node.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [hasFull, open, props.body]);
  const offerMore = hasFull && (open || cut || Boolean(full?.addsMore));
  return (
    <li ref={props.rowRef} className="relative min-w-0">
      <div
        className={cn(
          "group/row relative isolate flex min-w-0 gap-3 rounded-[10px] px-3 py-3.5 transition-colors duration-[120ms]",
          props.canOpen === false ? null : "hover:bg-hover",
          "has-[[data-row-open]:focus-visible]:outline-2 has-[[data-row-open]:focus-visible]:-outline-offset-2 has-[[data-row-open]:focus-visible]:outline-brand/55",
        )}
      >
        <button
          type="button"
          data-row-open
          aria-label={
            props.canOpen === false
              ? props.title
              : `${props.title}. ${props.openLabel ?? "Open session"}`
          }
          className={cn(
            "absolute inset-0 z-0 rounded-[10px] outline-none",
            props.canOpen === false ? "cursor-default" : "cursor-pointer",
          )}
          onClick={props.onOpen}
        />
        <span className="pointer-events-none relative mt-0.5 inline-flex shrink-0 self-start">
          <LogoTile icon={props.icon} />
          {props.unread ? (
            <span
              aria-label="Unread"
              className="absolute -right-0.5 -top-0.5 size-2.5 rounded-full bg-session-update ring-2 ring-canvas"
            />
          ) : null}
        </span>
        <div className="pointer-events-none relative flex min-w-0 flex-1 flex-col">
          <p className="line-clamp-2 min-w-0 text-sm font-medium leading-5 text-fg break-words">
            {props.title}
          </p>
          {props.subtitle ? (
            <p className="line-clamp-1 min-w-0 text-[0.8125rem] leading-5 text-fg-subtle break-words">
              {props.subtitle}
            </p>
          ) : null}
          {open && full ? (
            full.content
          ) : props.body ? (
            <div
              ref={bodyRef}
              data-inbox-clamp="2"
              className="line-clamp-2 min-w-0 text-sm leading-5 text-fg-muted break-words"
            >
              {props.body}
            </div>
          ) : null}
          {props.details}
          <p className="mt-0.5 flex min-w-0 items-baseline text-xs leading-[18px] text-fg-subtle">
            {props.meta.length > 0 ? (
              <>
                <span className="min-w-0 truncate">{props.meta.join(" · ")}</span>
                <span aria-hidden="true" className="shrink-0 px-1">
                  ·
                </span>
              </>
            ) : null}
            <span className="pointer-events-auto relative z-10 shrink-0 tabular-nums">
              <RelativeTime date={props.when} />
            </span>
            {offerMore ? (
              <>
                <span aria-hidden="true" className="shrink-0 px-1">
                  ·
                </span>
                <button
                  type="button"
                  aria-expanded={open}
                  aria-label={`${open ? "Less" : "More"}: ${props.title}`}
                  onClick={() => {
                    if (!open) full?.onOpen?.();
                    setOpen(!open);
                  }}
                  className="pointer-events-auto relative z-10 shrink-0 rounded-[4px] font-medium text-fg-muted underline decoration-border-strong underline-offset-4 transition-colors duration-[120ms] hover:text-fg hover:decoration-current focus-visible:outline-2 focus-visible:outline-brand/55 pointer-coarse:after:absolute pointer-coarse:after:-inset-x-2 pointer-coarse:after:-inset-y-3"
                >
                  {open ? "Less" : "More"}
                </button>
              </>
            ) : null}
          </p>
          {props.actions ? (
            <div className="pointer-events-auto relative z-10 mt-3 flex flex-wrap items-center gap-2">
              {props.actions}
            </div>
          ) : null}
        </div>
        <div className="relative z-10 -mr-1.5 -mt-1 flex shrink-0 items-center self-start">
          {props.dismiss ? (
            <button
              type="button"
              aria-label={`${props.dismiss.label}: ${props.title}`}
              title={props.dismiss.label}
              disabled={props.dismiss.pending}
              onClick={props.dismiss.onDismiss}
              className="grid size-8 place-items-center rounded-[10px] text-fg-subtle transition-[color,background-color] duration-[120ms] hover:bg-surface-3 hover:text-fg focus-visible:outline-2 focus-visible:outline-brand/55 disabled:pointer-events-none disabled:opacity-50 pointer-coarse:size-11"
            >
              <XIcon aria-hidden="true" className="size-4" />
            </button>
          ) : null}
          {props.menu ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  aria-label={`More actions for ${props.title}`}
                  className="grid size-8 place-items-center rounded-[10px] text-fg-subtle transition-colors duration-[120ms] hover:bg-surface-3 hover:text-fg data-[state=open]:bg-surface-3 data-[state=open]:text-fg pointer-coarse:size-11"
                >
                  <MoreHorizontalIcon aria-hidden="true" className="size-4" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-48">
                {props.menu}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
        </div>
      </div>
    </li>
  );
}
