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
import type { ReactNode } from "react";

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
 * of truncating to one. Otherwise they match the flush resource list: the same
 * tile, hairlines inset to the text, 10px hover wash and one row target.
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
  icon: ReactNode;
  unread: boolean;
  title: string;
  subtitle?: string;
  body?: ReactNode;
  /** Rich content shown in full (a notification's message and facts). */
  content?: ReactNode;
  meta: string[];
  when: string;
  actions?: ReactNode;
  /** More actions; left out when the row's open and dismiss cover them all. */
  menu?: ReactNode;
  /** One-click removal, shown on hover or focus (always on touch). */
  dismiss?: { label: string; pending: boolean; onDismiss: () => void };
  onOpen: () => void;
  /** What opening the row does, for assistive technology. */
  openLabel?: string;
  /** False when the row opens nothing (another member's private session). */
  canOpen?: boolean;
}) {
  return (
    <li className="relative min-w-0">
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
          {props.body ? (
            <div className="line-clamp-2 min-w-0 text-sm leading-5 text-fg-muted break-words">
              {props.body}
            </div>
          ) : null}
          {props.content}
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
              className="grid size-8 place-items-center rounded-[10px] text-fg-subtle opacity-0 transition-[opacity,color,background-color] duration-[120ms] hover:bg-surface-3 hover:text-fg focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-brand/55 group-hover/row:opacity-100 group-focus-within/row:opacity-100 disabled:pointer-events-none disabled:opacity-50 pointer-coarse:size-11 pointer-coarse:opacity-100"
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
