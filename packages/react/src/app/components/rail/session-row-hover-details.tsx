import {
  BotIcon,
  CalendarClockIcon,
  GitForkIcon,
  PanelsTopLeftIcon,
  SquareTerminalIcon,
  ZapIcon,
} from "lucide-react";
import type { ReactNode } from "react";

import { CreatorMonogram } from "../creator-monogram";
import { modelDisplayName } from "../model-identity";
import { ModelPlanMark } from "../model-plan-mark";
import {
  formatAbsoluteTime,
  formatExactTime,
  formatRelativeTime,
  inSentence,
  useMinuteNow,
} from "../../../ui/relative-time";
import { StatusBadge } from "../../../ui/status-badge";
import {
  type CreatorRef,
  creatorInitials,
  creatorLabel,
  machineCreatorDisplay,
} from "../../lib/creator-initials";
import { useResolvedCreator } from "../../lib/creator-labels";
import { sessionHoverFacts } from "../../lib/session-hover-facts";
import type { RailSession } from "../../lib/session-list-entry";
import { cn } from "../../lib/utils";

/** One quiet fact: a 16px icon slot, then text that wraps under itself. */
function FactRow({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return (
    <div className="flex min-w-0 items-start gap-2 text-xs leading-4">
      <span className="flex size-4 shrink-0 items-center justify-center text-og-fg-subtle [&>svg]:size-3.5">
        {icon}
      </span>
      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{children}</span>
    </div>
  );
}

function Timestamp({
  label,
  iso,
  relative,
  now,
}: {
  label: string;
  iso: string;
  relative: boolean;
  now: number;
}) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  const text = relative ? formatRelativeTime(date, { now }) : formatAbsoluteTime(date, { now });
  return (
    <span className="whitespace-nowrap">
      {label}{" "}
      <time dateTime={date.toISOString()} title={formatExactTime(date)} className="tabular-nums">
        {inSentence(text)}
      </time>
    </span>
  );
}

/**
 * The sidebar hover: what this session is doing and whether it needs you,
 * from the compact list row alone. Order follows importance - full title,
 * status with its real waiting or blocking context, model, sub-agent and
 * background activity, then a quiet footer. Anything empty or zero is left
 * out rather than shown as a blank label or "0".
 */
export function SessionRowHoverDetails({
  session,
  title,
  descendantCount,
  descendantCountTruncated,
  showCreator = true,
  now: fixedNow,
}: {
  session: RailSession;
  title: string;
  descendantCount: number;
  descendantCountTruncated: boolean;
  /** Creator attribution only helps in a workspace other people share. */
  showCreator?: boolean | undefined;
  /** A fixed clock for tests and previews; otherwise labels refresh each minute. */
  now?: number | undefined;
}) {
  useMinuteNow();
  const now = fixedNow ?? Date.now();
  const facts = sessionHoverFacts(session, { descendantCount, descendantCountTruncated, now });
  const createdBy: CreatorRef =
    useResolvedCreator(session.workspaceId, session.createdBy) ?? session.createdBy;
  // API keys (even subject-frozen ones) and services get the bot icon.
  const machineCreator = machineCreatorDisplay(createdBy) !== null;
  const creatorName =
    showCreator &&
    (machineCreator || createdBy.kind === "service" || creatorInitials(createdBy) !== null)
      ? creatorLabel(createdBy)
      : null;
  const hasActivity = Boolean(facts.model || facts.subAgents || facts.commands);

  return (
    <div data-session-row-hover-details className="grid min-w-0 grid-cols-1 gap-3">
      <div className="grid min-w-0 gap-2">
        <p className="text-sm font-medium leading-snug text-og-fg [overflow-wrap:anywhere]">
          {title}
        </p>
        <div data-session-hover-status className="grid min-w-0 gap-1">
          <StatusBadge
            variant="dot"
            tone={facts.status.tone}
            pulse={facts.status.live}
            className="text-og-fg"
          >
            {facts.status.label}
          </StatusBadge>
          {facts.context.map((line) => (
            <p
              key={line}
              className="pl-3 text-xs leading-4 text-og-fg-muted [overflow-wrap:anywhere]"
            >
              {line}
            </p>
          ))}
        </div>
        {facts.reason ? (
          <p
            data-session-hover-reason
            className="line-clamp-3 border-l-2 border-og-border pl-2.5 text-xs leading-relaxed text-og-fg-muted [overflow-wrap:anywhere]"
          >
            {facts.reason}
          </p>
        ) : null}
        {facts.origin ? (
          <div className="text-og-fg-muted">
            <FactRow
              icon={
                facts.origin.kind === "site" ? (
                  <PanelsTopLeftIcon aria-hidden="true" />
                ) : facts.origin.kind === "schedule" ? (
                  <CalendarClockIcon aria-hidden="true" />
                ) : (
                  <ZapIcon aria-hidden="true" />
                )
              }
            >
              {facts.origin.label}
            </FactRow>
          </div>
        ) : null}
      </div>

      {hasActivity ? (
        <div data-session-hover-activity className="grid min-w-0 gap-1.5">
          {facts.model ? (
            <FactRow
              icon={<ModelPlanMark modelId={facts.model.id} className="size-3.5 text-og-fg" />}
            >
              <span className="font-medium text-og-fg">{modelDisplayName(facts.model.id)}</span>
              {facts.model.effort ? (
                <span className="text-og-fg-muted"> · {facts.model.effort}</span>
              ) : null}
            </FactRow>
          ) : null}
          {facts.subAgents ? (
            <FactRow icon={<GitForkIcon aria-hidden="true" />}>
              <span className="text-og-fg">{facts.subAgents.total}</span>
              {facts.subAgents.parts.map((part) => (
                <span
                  key={part.label}
                  className={cn(
                    part.tone === "attention"
                      ? "text-og-status-waiting"
                      : part.tone === "danger"
                        ? "text-og-danger"
                        : "text-og-fg-muted",
                  )}
                >
                  <span className="text-og-fg-subtle"> · </span>
                  {part.label}
                </span>
              ))}
            </FactRow>
          ) : null}
          {facts.commands ? (
            <FactRow icon={<SquareTerminalIcon aria-hidden="true" />}>
              <span className="text-og-fg">{facts.commands}</span>
            </FactRow>
          ) : null}
        </div>
      ) : null}

      <div
        data-session-hover-footer
        className="grid min-w-0 gap-1 border-t border-og-border pt-2.5 text-xs leading-4 text-og-fg-subtle"
      >
        {creatorName ? (
          <div className="flex min-w-0 items-center gap-2">
            {createdBy.kind === "subject" && !machineCreator ? (
              <CreatorMonogram createdBy={createdBy} showTitle={false} />
            ) : (
              <span className="flex size-4 shrink-0 items-center justify-center">
                <BotIcon aria-hidden="true" className="size-3.5" />
              </span>
            )}
            <span className="min-w-0 truncate text-og-fg-muted">{creatorName}</span>
          </div>
        ) : null}
        <p className="flex flex-wrap gap-x-1.5">
          <Timestamp label="Created" iso={session.createdAt} relative={false} now={now} />
          <span aria-hidden="true">·</span>
          <Timestamp label="Updated" iso={session.updatedAt} relative now={now} />
        </p>
      </div>
    </div>
  );
}
