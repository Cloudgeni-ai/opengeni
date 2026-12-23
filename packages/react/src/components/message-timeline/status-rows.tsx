import type { SessionStatus } from "@opengeni/sdk";
import {
  ArrowRightIcon,
  BotIcon,
  CalendarClockIcon,
  CheckCircle2Icon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CornerDownRightIcon,
  InboxIcon,
  PauseCircleIcon,
  PauseIcon,
  PencilLineIcon,
  PlayIcon,
  ShrinkIcon,
  TargetIcon,
  Trash2Icon,
  TriangleAlertIcon,
  XCircleIcon,
  ZapIcon,
} from "lucide-react";
import { type ComponentType, Fragment, type ReactNode, useId, useState } from "react";
import { cn } from "../../lib/cn";
import { formatClockTime } from "../../lib/clock-time";
import { formatRelativeTime, truncate } from "../../lib/format";
import { type OpenGeniText, useOpenGeniText } from "../../messages/runtime";
import { sessionStatusItemDisplayStatus } from "../../session-status-model";
import type {
  ContextCompactionItem,
  GoalItem,
  MachineInputBatchItem,
  MachineInputMember,
  NoticeItem,
  VideoArtifactPlaybackLoader,
  WorkerCompletionItem,
} from "../../timeline";
import { useAgentIdentity } from "../../timeline/agent-identity";
import { AgentRow, AgentRowSection, AgentRowText } from "../../timeline/agent-row";
import { AllowanceExhaustedRow } from "../../timeline/allowance-exhausted-row";
import { CardRequiredRow } from "../../timeline/card-required-row";
import { compactionPresentation } from "../../timeline/compaction-copy";
import { useEntranceAnimation } from "../../timeline/entrance";
import {
  goalLandmarkText,
  groupMachineInputMembers,
  workerCompletionPresentation,
  workerCompletionSections,
} from "../../timeline/landmark-model";
import { useOpenDecisionCard } from "../../timeline/decision-card-link";
import { LearningRefusalRow } from "../../timeline/learning-refusal-row";
import {
  noticeApprovalAnswered,
  noticeDisplayText,
  noticeIsResolvedApproval,
  noticeTone,
} from "../../timeline/notice-presentation";
import type { AgentTitleParts } from "../../timeline/platform-activity-presentation";
import { refusedUpdateText } from "../../timeline/refused-update-copy";
import { SessionUsageLimitRow } from "../../timeline/session-usage-limit-row";
import { formatElapsed } from "../../timeline/turn-summary";
import { durationBetween } from "../../timeline/work-presentation";
import { ChildSessionLink } from "../child-session-link";
import {
  MACHINE_INPUT_META,
  agentMemberSessionId,
  agentMemberText,
  agentMemberTitle,
  automationRunLine,
  cleanMachineInputSummary,
  isAgentMember,
  isAutomationRunBatch,
  machineInputBatchLabel,
  machineInputSummaryIsUseful,
  readableMachineInputSource,
} from "../machine-input-display";
import { SESSION_STATUS_META, StatusDot } from "../session-status";
import { WAITING_PILL_CLASS } from "./chrome";
import { SLOT, withSlot } from "./slots";
import { VideoGenerationResultRow } from "./video-row";

export function CompactionRow({ item }: { item: ContextCompactionItem }) {
  const t = useOpenGeniText();
  const enter = useEntranceAnimation();
  const detailsId = useId();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const { title, trigger, subtitle, details, failed, wraps } = compactionPresentation(t, item);
  const pill = failed
    ? "border-og-status-failed/35 bg-og-status-failed/10 text-og-status-failed"
    : item.phase === "started"
      ? WAITING_PILL_CLASS
      : NEUTRAL_PILL;
  return (
    <div className={cn(enter && "animate-og-enter", "flex min-w-0 flex-col items-center gap-1.5")}>
      <div
        className={cn(
          "inline-flex min-w-0 max-w-full flex-col items-center gap-0.5 border px-3 py-1.5 text-og-sm",
          // A failure's recovery step may wrap on narrow screens; a full pill
          // radius would pinch its second line.
          wraps ? "rounded-og-lg" : "rounded-full",
          pill,
        )}
        role="status"
      >
        <span className="inline-flex min-w-0 max-w-full items-center gap-1.5">
          <ShrinkIcon className="size-3.5 shrink-0" />
          <span className="min-w-0 truncate">
            {title}
            {trigger ? ` · ${trigger}` : ""}
          </span>
        </span>
        {subtitle || details ? (
          <span
            className={cn(
              "min-w-0 max-w-full text-og-xs",
              wraps ? "text-balance text-center" : "inline-flex items-center gap-1",
            )}
          >
            {subtitle ? (
              <span className={cn("opacity-80", !wraps && "min-w-0 truncate")}>{subtitle}</span>
            ) : null}
            {subtitle && details && wraps ? " " : null}
            {details ? (
              <button
                type="button"
                aria-expanded={detailsOpen}
                aria-controls={detailsId}
                onClick={() => setDetailsOpen((open) => !open)}
                className={cn(
                  "inline-flex shrink-0 items-center gap-0.5 whitespace-nowrap rounded-og-sm align-baseline font-medium underline-offset-2",
                  "hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-current/40",
                  "pointer-coarse:-my-2 pointer-coarse:px-1 pointer-coarse:py-2",
                )}
              >
                {t("messageTimeline.details")}
                <ChevronDownIcon
                  aria-hidden
                  className={cn("size-3 transition-transform", detailsOpen && "rotate-180")}
                />
              </button>
            ) : null}
          </span>
        ) : null}
      </div>
      {details ? (
        <div
          id={detailsId}
          hidden={!detailsOpen}
          data-og-compaction-details=""
          className="w-full max-w-md rounded-og-md border border-og-border bg-og-surface-1 px-3 py-2 text-left text-og-xs text-og-fg-muted"
        >
          {details.note ? <p className="mb-2">{details.note}</p> : null}
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
            {details.facts.map((fact) => (
              <Fragment key={fact.label}>
                <dt className="text-og-fg-subtle">{fact.label}</dt>
                <dd className="max-h-40 min-w-0 overflow-auto whitespace-pre-wrap break-words font-og-mono">
                  {fact.value}
                </dd>
              </Fragment>
            ))}
          </dl>
        </div>
      ) : null}
    </div>
  );
}

/**
 * A worker session reporting back to its manager in older history: the child's
 * completion arrived as a `user.message` carrying a `childCompletion` payload.
 * It draws as the same named agent row as every other inbound agent update:
 * the outcome and goal on the row, the report, evidence, and any paused
 * reason behind the disclosure, and a deep link into the child.
 */
type WorkerCompletionMeta = {
  title: AgentTitleParts;
  icon: ComponentType<{ className?: string }>;
  failed: boolean;
};

function workerCompletionMeta(
  t: OpenGeniText,
  item: WorkerCompletionItem,
  name: string | null,
): WorkerCompletionMeta {
  const { title, outcome } = workerCompletionPresentation(t, item, name);
  const icon =
    outcome === "failed"
      ? XCircleIcon
      : outcome === "paused"
        ? PauseCircleIcon
        : outcome === "completed"
          ? CheckCircle2Icon
          : BotIcon;
  return { title, icon, failed: outcome === "failed" };
}

export function WorkerCompletionRow({
  item,
  onOpenSession,
}: {
  item: WorkerCompletionItem;
  onOpenSession?: ((sessionId: string) => void) | undefined;
}) {
  const t = useOpenGeniText();
  const enter = useEntranceAnimation();
  const identity = useAgentIdentity();
  const meta = workerCompletionMeta(t, item, identity.titleFor(item.childSessionId));
  const Icon = meta.icon;
  const details = workerCompletionSections(t, item);
  return (
    <div className={cn(enter && "animate-og-enter", "min-w-0")}>
      <AgentRow
        icon={<Icon />}
        title={meta.title}
        preview={item.goalText ? truncate(item.goalText, 240) : null}
        previewLines={2}
        sessionId={item.childSessionId}
        onOpenSession={onOpenSession ?? identity.onOpenSession}
        failed={meta.failed}
      >
        {details.length > 0 ? (
          <>
            {details.map((detail) => (
              <AgentRowSection key={detail.label} label={detail.label} muted={detail.muted}>
                {detail.value}
              </AgentRowSection>
            ))}
          </>
        ) : undefined}
      </AgentRow>
    </div>
  );
}

export function SessionStatusRow({
  item,
}: {
  item: {
    status: SessionStatus;
    blocked?: true;
    archived?: true;
    occurredAt: string;
    resolvedAt?: string;
  };
}) {
  const t = useOpenGeniText();
  const enter = useEntranceAnimation();
  const status = sessionStatusItemDisplayStatus(item);
  const meta = SESSION_STATUS_META(t)[status];
  return (
    <div
      className={cn(
        enter && "animate-og-enter",
        "flex items-center gap-3 text-og-xs text-og-fg-subtle",
      )}
      role="status"
    >
      <span className="h-px flex-1 bg-og-border" />
      <span className="inline-flex items-center gap-1.5">
        {item.resolvedAt ? null : <StatusDot status={status} className="size-1" />}
        {item.resolvedAt ? t("messageTimeline.workResumed") : meta.label.toLowerCase()} ·{" "}
        {formatRelativeTime(t, item.resolvedAt ?? item.occurredAt)}
      </span>
      <span className="h-px flex-1 bg-og-border" />
    </div>
  );
}

/**
 * The per-action presentation of a goal landmark pill. Each of the six goal
 * actions reads distinctly, but the palette stays quiet — color is spent only on
 * the two states that genuinely earn it, the rest are neutral pills set apart by
 * their glyph alone:
 *
 *   completed   success      green (status-idle) check — the only "done" hue
 *   paused      attention    waiting-tinted pause — a held goal asks to resume
 *   set         a landmark   a quiet accent target — opening a fresh goal
 *   resumed     forward      neutral play — motion picking back up
 *   updated     a revision   neutral pencil — the goal text changed
 *   continuation steady on   neutral arrow — still tracking the same goal
 *
 * The pill class is the established badge convention (`text-X border-X/30
 * bg-X/10`); neutral actions reuse the surface/border tokens so a clean run of
 * landmarks stays calm rather than a row of colored chips.
 */
type GoalMeta = { label: string; pill: string; icon: ComponentType<{ className?: string }> };

const NEUTRAL_PILL = "border-og-border bg-og-surface-1 text-og-fg-muted";

// Shared production chunks can be cyclic. Resolve icon bindings during render,
// after their modules initialize, rather than permanently capturing undefined.
function goalMeta(t: OpenGeniText, action: GoalItem["action"]): GoalMeta {
  const metadata: Record<GoalItem["action"], GoalMeta> = {
    set: {
      label: t("messageTimeline.goalSet"),
      pill: "border-og-accent/30 bg-og-accent/10 text-og-accent",
      icon: TargetIcon,
    },
    updated: { label: t("messageTimeline.goalUpdated"), pill: NEUTRAL_PILL, icon: PencilLineIcon },
    completed: {
      label: t("messageTimeline.goalCompleted"),
      pill: "border-og-status-idle/30 bg-og-status-idle/10 text-og-status-idle",
      icon: CheckIcon,
    },
    paused: {
      label: t("messageTimeline.goalPaused"),
      pill: WAITING_PILL_CLASS,
      icon: PauseIcon,
    },
    resumed: { label: t("messageTimeline.goalResumed"), pill: NEUTRAL_PILL, icon: PlayIcon },
    cleared: { label: t("messageTimeline.goalCleared"), pill: NEUTRAL_PILL, icon: Trash2Icon },
    held: {
      label: t("messageTimeline.goalHeld"),
      pill: WAITING_PILL_CLASS,
      icon: PauseCircleIcon,
    },
    continuation: {
      label: t("messageTimeline.continuingTowardTheGoal"),
      pill: NEUTRAL_PILL,
      icon: ArrowRightIcon,
    },
  };
  return metadata[action];
}

/**
 * A goal landmark pill. Resolves its label, accent/tone, and glyph from
 * {@link goalMeta} so all six actions are visually distinguishable while the
 * palette stays restrained — see that table for the per-action rationale.
 */
export function GoalRow({ item }: { item: GoalItem }) {
  const t = useOpenGeniText();
  const enter = useEntranceAnimation();
  const { pill, icon: Icon } = goalMeta(t, item.action);
  return (
    <div className={cn(enter && "animate-og-enter", "flex justify-center")}>
      <span
        className={cn(
          "inline-flex max-w-full items-center gap-1.5 rounded-full border px-3 py-1 text-og-sm",
          pill,
        )}
      >
        <Icon className="size-3.5 shrink-0" />
        <span className="truncate">{goalLandmarkText(t, item)}</span>
      </span>
    </div>
  );
}

export function MachineInputBatchRow({
  item,
  onOpenSession,
  loadVideoArtifactPlayback,
}: {
  item: MachineInputBatchItem;
  onOpenSession?: ((sessionId: string) => void) | undefined;
  loadVideoArtifactPlayback?: VideoArtifactPlaybackLoader | undefined;
}) {
  const t = useOpenGeniText();
  const enter = useEntranceAnimation();
  const identity = useAgentIdentity();
  const label = machineInputBatchLabel(t, item.members, identity.titleFor);
  const single = item.members.length === 1 ? item.members[0]! : null;
  if (isAutomationRunBatch(item.members)) {
    return <AutomationRunRow item={item} />;
  }
  if (single?.kind === "media_generation_result" && single.result) {
    return (
      <VideoGenerationResultRow
        result={single.result}
        loadVideoArtifactPlayback={loadVideoArtifactPlayback}
      />
    );
  }
  const singleSummary = single ? cleanMachineInputSummary(single.summary) : "";
  // An agent's words live in its named row behind the pill; the pill already
  // says who it is from, so nothing repeats beneath it.
  const showCollapsedSummary =
    !item.compact &&
    single != null &&
    !isAgentMember(single) &&
    machineInputSummaryIsUseful(t, single.kind, singleSummary);

  return (
    <div className={cn(enter && "animate-og-enter", "flex flex-col items-center gap-1.5")}>
      <details
        className="group w-full max-w-full"
        data-og-machine-input-batch=""
        title={t("messageTimeline.receivedClocktime", {
          clockTime: formatClockTime(t, item.occurredAt),
        })}
      >
        <summary className="flex cursor-pointer list-none justify-center [&::-webkit-details-marker]:hidden">
          <span
            className={cn(
              "inline-flex max-w-full items-center gap-1.5 rounded-full border px-3 py-1 text-og-sm",
              NEUTRAL_PILL,
            )}
          >
            <ChevronRightIcon
              aria-hidden
              className="size-3.5 shrink-0 transition-transform group-open:rotate-90"
            />
            <span className="truncate">{label}</span>
          </span>
        </summary>
        <div className="mx-auto mt-2 w-full max-w-lg space-y-1.5 border-t border-og-border/50 pt-2">
          <p className="text-og-xs text-og-fg-subtle">
            {t("messageTimeline.received")}{" "}
            <time dateTime={item.occurredAt}>{formatClockTime(t, item.occurredAt)}</time>
          </p>
          {groupMachineInputMembers(item.members).map((group) =>
            group.kind === "agent" ? (
              <AgentMemberRow
                key={group.members[0]!.id}
                members={group.members}
                onOpenSession={onOpenSession}
              />
            ) : (
              <MachineInputRow
                key={group.member.id}
                member={group.member}
                onOpenSession={onOpenSession}
                loadVideoArtifactPlayback={loadVideoArtifactPlayback}
              />
            ),
          )}
        </div>
      </details>
      {showCollapsedSummary ? (
        <p className="max-w-lg px-3 text-center text-og-xs leading-4 text-og-fg-subtle">
          {truncate(singleSummary, 160)}
        </p>
      ) : null}
    </div>
  );
}

/**
 * An automation acted in this chat: one quiet line saying what happened,
 * above the agent's answer. Its instructions are the agent's business and
 * never shown here.
 */
function AutomationRunRow({ item }: { item: MachineInputBatchItem }) {
  const t = useOpenGeniText();
  const enter = useEntranceAnimation();
  const line = automationRunLine(t, item.members);
  const Icon = item.members.some((member) => (member.automation?.eventCount ?? 0) > 0)
    ? ZapIcon
    : CalendarClockIcon;
  const received = t("messageTimeline.receivedClocktime", {
    clockTime: formatClockTime(t, item.occurredAt),
  });
  return (
    <div
      className={cn(enter && "animate-og-enter", "flex justify-center px-3")}
      data-og-automation-run=""
    >
      <p
        className="inline-flex max-w-lg min-w-0 items-start gap-1.5 text-og-sm text-og-fg-muted"
        title={`${line}\n${received}`}
      >
        <Icon aria-hidden className="mt-[0.2em] size-3.5 shrink-0 text-og-fg-subtle" />
        <span className="line-clamp-2 text-center">{line}</span>
        <span className="sr-only">
          {" · "}
          <time dateTime={item.occurredAt}>{received}</time>
        </span>
      </p>
    </div>
  );
}

function agentMemberIcon(member: MachineInputBatchItem["members"][number]): ReactNode {
  if (member.kind === "child_terminal_result" && member.classification === "failure") {
    return <XCircleIcon />;
  }
  if (member.kind === "child_paused") return <PauseCircleIcon />;
  return <CornerDownRightIcon />;
}

/** One named row for an update sent by (or about) another agent. */
function AgentMemberRow({
  members,
  onOpenSession,
}: {
  members: MachineInputBatchItem["members"];
  onOpenSession?: ((sessionId: string) => void) | undefined;
}) {
  const t = useOpenGeniText();
  const identity = useAgentIdentity();
  const latest = members[members.length - 1]!;
  const sessionId = agentMemberSessionId(latest);
  const title = agentMemberTitle(t, latest, identity.titleFor(sessionId));
  const texts = members.map((member) => agentMemberText(t, member));
  const latestText = texts[texts.length - 1]!;
  const bodies = texts
    .map((text, index) => ({ id: members[index]!.id, body: text.body }))
    .filter((entry) => entry.body.length > 0);
  return (
    <AgentRow
      icon={agentMemberIcon(latest)}
      title={title}
      preview={latestText.preview ? truncate(latestText.preview, 320) : null}
      previewLines={2}
      meta={members.length > 1 ? `+${members.length - 1} earlier` : null}
      sessionId={sessionId}
      onOpenSession={onOpenSession ?? identity.onOpenSession}
      failed={latest.kind === "child_terminal_result" && latest.classification === "failure"}
    >
      {bodies.length > 0 ? (
        <>
          {bodies.map((entry) => (
            <AgentRowText key={entry.id}>{entry.body}</AgentRowText>
          ))}
        </>
      ) : undefined}
    </AgentRow>
  );
}

function MachineInputRow({
  member,
  onOpenSession,
  loadVideoArtifactPlayback,
}: {
  member: MachineInputBatchItem["members"][number];
  onOpenSession?: ((sessionId: string) => void) | undefined;
  loadVideoArtifactPlayback?: VideoArtifactPlaybackLoader | undefined;
}) {
  const t = useOpenGeniText();
  if (member.kind === "media_generation_result" && member.result) {
    return (
      <VideoGenerationResultRow
        result={member.result}
        loadVideoArtifactPlayback={loadVideoArtifactPlayback}
        compact
      />
    );
  }
  const source = readableMachineInputSource(member.sourceId);
  // An automation run says what happened; its summary may be its instructions.
  const automation = member.kind === "scheduled_occurrence";
  const summary = automation ? "" : cleanMachineInputSummary(member.summary);
  return (
    <div className="flex min-w-0 items-start gap-2.5">
      <span className="mt-2 size-1.5 shrink-0 rounded-full bg-og-fg-subtle" aria-hidden />
      <div className="min-w-0 flex-1">
        <span className="text-og-control font-medium text-og-fg-muted">
          {automation ? automationRunLine(t, [member]) : MACHINE_INPUT_META(t)[member.kind]}
        </span>
        {source && !automation && (
          <span className="ml-1.5 text-og-control text-og-fg-subtle">
            {t("messageTimeline.fromSource", { source })}
          </span>
        )}
        {summary ? (
          <p className="mt-0.5 whitespace-pre-wrap break-words text-og-menu leading-5 text-og-fg">
            {truncate(summary, 320)}
          </p>
        ) : null}
        <ChildSessionLink
          kind={member.kind}
          sourceId={member.sourceId}
          onOpenSession={onOpenSession}
        />
      </div>
    </div>
  );
}

/** Something this chat could not take in, so its agent never reads it: which
 * kind it was, who sent it, and the way to that chat. */
function RefusedUpdateRow({
  update,
  onOpenSession,
}: {
  update: MachineInputMember;
  onOpenSession?: ((sessionId: string) => void) | undefined;
}) {
  const t = useOpenGeniText();
  const enter = useEntranceAnimation();
  const identity = useAgentIdentity();
  return (
    <div
      className={cn(
        enter && "animate-og-enter",
        "flex items-start gap-2.5 rounded-og-md border border-og-status-failed/35 bg-og-status-failed/10 px-3.5 py-2.5 text-og-menu text-og-fg",
      )}
      role="status"
      data-og-refused-update={update.kind}
    >
      <TriangleAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-og-status-failed" />
      <div className="min-w-0 flex-1">
        <p className="break-words">
          {refusedUpdateText(t, update, identity.titleFor(agentMemberSessionId(update)))}
        </p>
        <ChildSessionLink
          kind={update.kind}
          sourceId={update.sourceId}
          onOpenSession={onOpenSession ?? identity.onOpenSession}
        />
      </div>
    </div>
  );
}

/** A decision card the agent put in someone's inbox or took back: one quiet
 * line that leads to the card where the host has an inbox. */
function DecisionCardRow({ item, cardId }: { item: NoticeItem; cardId: string }) {
  const enter = useEntranceAnimation();
  const open = useOpenDecisionCard(cardId);
  const line = "inline-flex max-w-lg min-w-0 items-start gap-1.5 text-og-sm text-og-fg-muted";
  const inside = (
    <>
      <InboxIcon aria-hidden className="mt-[0.2em] size-3.5 shrink-0 text-og-fg-subtle" />
      <span className="line-clamp-2 text-center">{item.text}</span>
      {open ? (
        <ChevronRightIcon aria-hidden className="mt-[0.2em] size-3.5 shrink-0 text-og-fg-subtle" />
      ) : null}
    </>
  );
  return (
    <div
      className={cn(enter && "animate-og-enter", "flex justify-center px-3")}
      data-og-decision-card={item.decisionCard?.state}
    >
      {open ? (
        <button
          type="button"
          onClick={open}
          className={cn(
            line,
            "cursor-pointer rounded-og-sm transition-colors hover:text-og-fg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-og-accent pointer-coarse:min-h-11 pointer-coarse:items-center",
          )}
        >
          {inside}
        </button>
      ) : (
        <p className={line}>{inside}</p>
      )}
    </div>
  );
}

export function NoticeRow({
  item,
  onOpenSession,
}: {
  item: NoticeItem;
  onOpenSession?: ((sessionId: string) => void) | undefined;
}) {
  const t = useOpenGeniText();
  const enter = useEntranceAnimation();
  if (item.allowance) return <AllowanceExhaustedRow refusal={item.allowance} />;
  if (item.sessionUsageLimit) return <SessionUsageLimitRow stop={item.sessionUsageLimit} />;
  if (item.learningRefusal) return <LearningRefusalRow refusal={item.learningRefusal} />;
  if (item.cardRequired) return <CardRequiredRow item={item} />;
  if (item.decisionCard) return <DecisionCardRow item={item} cardId={item.decisionCard.cardId} />;
  if (item.refusedUpdate)
    return <RefusedUpdateRow update={item.refusedUpdate} onOpenSession={onOpenSession} />;
  if (item.retriedAttempt) {
    // The turn's final outcome carries the failure that still matters; this
    // retried attempt stays one quiet step, its recorded text a click away.
    return (
      <details className="group text-og-sm text-og-fg-muted" role="note" data-og-retried-attempt="">
        <summary className="flex cursor-pointer list-none items-center gap-2 py-1 [&::-webkit-details-marker]:hidden">
          <ChevronRightIcon
            aria-hidden
            className="size-3.5 transition-transform group-open:rotate-90"
          />
          <StatusDot status="failed" className="size-1" />
          <span title={new Date(item.occurredAt).toLocaleString(t.locale)}>
            {t("messageTimeline.attemptFailedRetried")}
          </span>
        </summary>
        <div className="mt-1 pl-5">
          <p className="whitespace-pre-wrap break-words">{noticeDisplayText(t, item)}</p>
          {typeof item.details?.value === "string" ? (
            <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-og-sm bg-og-fg/5 p-2 font-og-mono text-og-control">
              {item.details.value}
            </pre>
          ) : null}
        </div>
      </details>
    );
  }
  if (item.recordedOutcome) {
    return (
      <details
        className="group text-og-sm text-og-fg-muted"
        role="note"
        data-og-recorded-outcome="wait"
      >
        <summary className="flex cursor-pointer list-none items-center gap-2 py-1 [&::-webkit-details-marker]:hidden">
          <ChevronRightIcon
            aria-hidden
            className="size-3.5 transition-transform group-open:rotate-90"
          />
          <span title={new Date(item.occurredAt).toLocaleString(t.locale)}>
            {recordedWaitSummary(t, item)}
          </span>
        </summary>
        <p className="mt-1 whitespace-pre-wrap break-words pl-5 text-og-fg-muted">{item.text}</p>
      </details>
    );
  }
  const presentedTone = noticeTone(item);
  const resolvedApproval = noticeIsResolvedApproval(item);
  const answeredApproval = noticeApprovalAnswered(item);
  const tone =
    presentedTone === "failed"
      ? "border-og-status-failed/35 bg-og-status-failed/10 text-og-status-failed"
      : presentedTone === "waiting"
        ? WAITING_PILL_CLASS
        : NEUTRAL_PILL;
  return (
    <div
      className={cn(
        enter && "animate-og-enter",
        "flex items-start gap-2.5 rounded-og-md border px-3.5 py-2.5 text-og-menu",
        tone,
      )}
      role="status"
    >
      {answeredApproval ? (
        <CheckIcon className="mt-0.5 size-4 shrink-0 opacity-70" aria-hidden="true" />
      ) : (
        <TriangleAlertIcon
          className={cn(
            "mt-0.5 size-4 shrink-0",
            (item.tone === "cancelled" || resolvedApproval) && "opacity-60",
          )}
          aria-hidden="true"
        />
      )}
      <div className="min-w-0 flex-1">
        <span className="whitespace-pre-wrap break-words">{noticeDisplayText(t, item)}</span>
        {item.details ? (
          <details className="mt-2 text-og-control">
            <summary className="cursor-pointer font-medium">{item.details.label}</summary>
            <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-og-sm bg-og-fg/5 p-2 font-og-mono">
              {typeof item.details.value === "string"
                ? item.details.value
                : JSON.stringify(item.details.value, null, 2)}
            </pre>
          </details>
        ) : null}
      </div>
      {item.action ? (
        <a
          className="shrink-0 rounded-og-sm border border-current/25 px-2 py-1 text-og-control font-medium hover:bg-current/10"
          href={item.action.url}
          rel="noreferrer"
          target="_blank"
        >
          {item.action.label}
        </a>
      ) : null}
    </div>
  );
}

/**
 * "Waited for 2 agents · 3m 5s" once later input ended the wait, otherwise
 * "Waiting for 2 agents · since 10:32" (with the date on a later day). The
 * reason stays behind the disclosure.
 */
function recordedWaitSummary(t: OpenGeniText, item: NoticeItem): ReactNode {
  const agents = item.waitingAgents ?? 0;
  const waitedMs = item.waitEndedAt
    ? durationBetween(item.occurredAt, item.waitEndedAt)
    : undefined;
  if (waitedMs !== undefined) {
    return withSlot(
      agents > 0
        ? t("timeline.noticePresentation.waitedForAgentsElapsed", { count: agents, elapsed: SLOT })
        : t("timeline.noticePresentation.waitedElapsed", { elapsed: SLOT }),
      <time dateTime={`PT${Math.floor(waitedMs / 1000)}S`}>{formatElapsed(t, waitedMs)}</time>,
    );
  }
  // An open wait is historical once its day has passed; keep its date visible.
  const started = new Date(item.occurredAt);
  const sameDay = started.toDateString() === new Date().toDateString();
  const text = item.waitEndedAt
    ? agents > 0
      ? t("timeline.noticePresentation.waitedForAgentsSince", { count: agents, since: SLOT })
      : t("timeline.noticePresentation.waitedSince", { since: SLOT })
    : agents > 0
      ? t("timeline.noticePresentation.waitingForAgentsSince", { count: agents, since: SLOT })
      : t("timeline.noticePresentation.waitingSince", { since: SLOT });
  return withSlot(
    text,
    <time dateTime={item.occurredAt}>
      {sameDay
        ? formatClockTime(t, item.occurredAt)
        : started.toLocaleString(t.locale, { dateStyle: "medium", timeStyle: "short" })}
    </time>,
  );
}
