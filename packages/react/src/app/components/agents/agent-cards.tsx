/**
 * Agents as cards: the Agents page's grid of the workspace's agents, and
 * ready-made agents (on Agents, New agent and New session's suggestions),
 * each opening its guided setup. One card shape for all of them.
 */
import type { ReactNode } from "react";
import { CalendarClockIcon, ZapIcon } from "lucide-react";
import { agentInitialsAvatar, type AgentSummary, type AgentTemplate } from "@opengeni/contracts";

import { inAppClick } from "../../../ui/in-app-click";
import { MetaChip } from "../../../ui/meta-chip";
import { RelativeTime } from "../../../ui/relative-time";
import { StatusBadge, type StatusBadgeProps } from "../../../ui/status-badge";
import { agentAvatar } from "../../lib/agent-avatar";
import { cn } from "../../lib/utils";
import { SessionAvatar } from "../session/session-avatar";

export const AGENT_CARD_CLASS =
  "group flex w-full min-w-0 cursor-pointer flex-col gap-3 rounded-[14px] border border-og-border bg-og-surface-1 p-4 text-left no-underline shadow-og-tw-xs transition-[background-color,border-color,box-shadow] duration-[120ms] hover:border-og-border-strong hover:shadow-og-tw-sm focus-visible:ring-2 focus-visible:ring-og-accent/50 focus-visible:outline-hidden";

/** A grid of cards: one column on a phone, two from small screens, `wide` three on large ones. */
export function AgentCardGrid({
  label,
  wide = false,
  className,
  children,
  ...rest
}: {
  label: string;
  wide?: boolean;
  className?: string | undefined;
  children: ReactNode;
} & Record<`data-${string}`, string>) {
  return (
    <ul
      aria-label={label}
      className={cn(
        "m-0 grid list-none auto-rows-fr grid-cols-1 gap-3 p-0 sm:grid-cols-2",
        wide && "xl:grid-cols-3",
        className,
      )}
      {...rest}
    >
      {children}
    </ul>
  );
}

/** Lowercases the first letter, for "Suggested: every Monday at 09:00". */
function lowerFirst(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}

/**
 * One of the workspace's agents: who it is and its one status, its job in
 * two lines, then what starts it and when it last ran.
 */
export function AgentCard({
  workspaceId,
  agent,
  href,
  onOpen,
  status,
  starts,
  lastRun,
}: {
  workspaceId: string;
  agent: Pick<
    AgentSummary,
    "id" | "name" | "description" | "visibility" | "avatar" | "templateKey"
  >;
  href: string;
  onOpen: () => void;
  status?: { key: string; label: string; tone: StatusBadgeProps["tone"] } | null | undefined;
  /** What starts it, in words; empty while its triggers load. */
  starts: string;
  lastRun?: string | Date | null | undefined;
}) {
  return (
    <li className="flex min-w-0">
      <a
        href={href}
        data-agent-card={agent.id}
        onClick={inAppClick(onOpen)}
        className={cn(AGENT_CARD_CLASS, "min-h-[8.5rem]")}
      >
        <span className="flex w-full min-w-0 items-center gap-3">
          <SessionAvatar
            avatar={agentAvatar(agent)}
            name={agent.name}
            workspaceId={workspaceId}
            seed={agent.id}
            size="md"
          />
          <span className="flex min-w-0 flex-1 items-center gap-1.5">
            <span className="truncate text-sm font-medium text-og-fg">{agent.name}</span>
            {/* Every shared agent is in Slack, so only Only me (app only) is marked. */}
            {agent.visibility === "private" ? (
              <MetaChip variant="soft" className="shrink-0">
                Only me
              </MetaChip>
            ) : null}
          </span>
          {status ? (
            <span data-agent-row-status={status.key} className="inline-flex shrink-0">
              <StatusBadge variant="dot" tone={status.tone}>
                {status.label}
              </StatusBadge>
            </span>
          ) : null}
        </span>
        {agent.description ? (
          <span className="line-clamp-2 text-xs leading-[18px] text-og-fg-muted">
            {agent.description}
          </span>
        ) : null}
        <span className="mt-auto flex min-w-0 flex-col gap-0.5 text-xs text-og-fg-subtle">
          <span className="truncate" data-agent-row-starts="">
            {starts}
          </span>
          {lastRun ? (
            <span className="truncate">
              <RelativeTime date={lastRun} prefix="Last ran" />
            </span>
          ) : null}
        </span>
      </a>
    </li>
  );
}

/**
 * A ready-made agent: who it is, its job and when it would run. The whole
 * card opens its setup; "Set up" only shows that it does. `marked` adds the
 * quiet "Agent" under its name, for places that also list other things.
 */
export function ReadyMadeCard({
  workspaceId,
  template,
  href,
  onOpen,
  suggested,
  marked = false,
  className,
}: {
  workspaceId: string;
  template: Pick<AgentTemplate, "key" | "name" | "description" | "avatar">;
  href: string;
  onOpen: () => void;
  /** When it would run, in words ("every Monday at 09:00"); null hides the line. */
  suggested?: string | null | undefined;
  marked?: boolean | undefined;
  className?: string | undefined;
}) {
  const event = suggested ? /^when\b/iu.test(suggested) : false;
  const When = event ? ZapIcon : CalendarClockIcon;
  return (
    <li className="flex min-w-0">
      <a
        href={href}
        aria-label={`Set up ${template.name}`}
        data-ready-made-agent={template.key}
        onClick={inAppClick(onOpen)}
        // The whole card is the action (no Set up button on it); it answers a press too.
        className={cn(AGENT_CARD_CLASS, "min-h-[9.5rem] active:bg-og-hover", className)}
      >
        <span className="flex w-full min-w-0 items-center gap-3">
          <SessionAvatar
            avatar={template.avatar ?? agentInitialsAvatar(template.name, template.key)}
            name={template.name}
            workspaceId={workspaceId}
            seed={template.key}
            size="md"
          />
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="line-clamp-2 text-sm font-medium text-og-fg [overflow-wrap:anywhere]">
              {template.name}
            </span>
            {marked ? <span className="text-xs text-og-fg-subtle">Agent</span> : null}
          </span>
        </span>
        {template.description ? (
          <span className="line-clamp-3 text-xs leading-[18px] text-og-fg-muted">
            {template.description}
          </span>
        ) : null}
        {suggested ? (
          <span
            className="mt-auto flex min-w-0 items-start gap-1.5 text-xs leading-[18px] text-og-fg-label"
            data-ready-made-suggested=""
          >
            <When aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-og-fg-subtle" />
            {/* Wraps rather than cutting off the time when three cards share a row. */}
            <span className="min-w-0">Suggested: {lowerFirst(suggested)}</span>
          </span>
        ) : null}
      </a>
    </li>
  );
}
