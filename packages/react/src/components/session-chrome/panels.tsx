import type { SessionPendingInputPreview } from "@opengeni/sdk";
import { Loader2Icon, PauseIcon, PlayIcon, Trash2Icon } from "lucide-react";
import type { UseGoalResult } from "../../hooks/use-goal";
import { cn } from "../../lib/cn";
import { useErrorMessage } from "../../lib/error-message";
import { type OpenGeniText, useOpenGeniText } from "../../messages/runtime";
import { ChildSessionLink } from "../child-session-link";
import { CommandResultsRow, isLostWithSandboxResult } from "./command-results";
import {
  type GoalPillState,
  sessionChromeGoalPillExplanation,
  sessionChromeGoalPillLabel,
} from "./goal-pill";
import { CANNOT_START, isUnansweredCard, waitingEmailLabel } from "../machine-input-display";
import { IconAction } from "./queue-panel";
import type { SessionChromeSignalTone } from "./types";
import type { SessionChromeWaitPresentation } from "./waiting";
import { StableLabel } from "../../lib/stable-label";

function pendingKindLabel(
  t: OpenGeniText,
  { kind, summary }: Pick<SessionPendingInputPreview, "kind" | "summary">,
): string {
  switch (kind) {
    case "child_terminal_result":
      return t("sessionChrome.childResult");
    case "child_requires_action":
      return t(
        CANNOT_START.test(summary)
          ? "sessionChrome.childCannotStart"
          : "sessionChrome.childNeedsInput",
      );
    case "child_requires_action_resolved":
      return t("sessionChrome.childUnblocked");
    case "child_paused":
      return t("sessionChrome.childPaused");
    case "child_waiting_capacity":
      return t("sessionChrome.childWaiting");
    case "child_progress":
      return t("sessionChrome.childProgress");
    case "agent_steer_instruction":
      return t("sessionChrome.steer");
    case "scheduled_occurrence":
      return t("sessionChrome.automation");
    case "goal_continuation":
      return t("sessionChrome.goalWake");
    case "agent_message":
      return t("sessionChrome.update");
    case "background_command_result":
      return t("sessionChrome.commandResult");
    case "session_wait_timeout":
      return (
        waitingEmailLabel(t, { kind, summary }) ??
        t(
          isUnansweredCard({ kind, summary })
            ? "sessionChrome.nobodyAnswered"
            : "sessionChrome.waitEnded",
        )
      );
    case "media_generation_result":
      return t("sessionChrome.videoResult");
    case "secret_use_approval_decided":
      return t("sessionChrome.secretUseAnswer");
    case "capability_setup_completed":
      return t("sessionChrome.setupFinished");
    default:
      return t("sessionChrome.incoming");
  }
}

export function toneClass(tone: SessionChromeSignalTone, selected: boolean): string {
  switch (tone) {
    case "accent":
      return "text-og-accent";
    case "waiting":
      return "text-og-status-waiting";
    case "running":
      return "text-og-status-running";
    default:
      return selected ? "text-og-fg" : "text-og-fg-subtle";
  }
}

export function IncomingPanel({
  inputs,
  onDismiss,
  onOpenSession,
}: {
  inputs: SessionPendingInputPreview[];
  onDismiss?: ((inputId: string) => void) | undefined;
  onOpenSession?: ((sessionId: string) => void) | undefined;
}) {
  const t = useOpenGeniText();
  // When a sandbox is shut down or lost, every command on it reports at once.
  // One row reads better than dozens of identical ones; each result still
  // reaches the agent. Ordinary results keep their own rows.
  const lostWithSandbox = inputs.filter(isLostWithSandboxResult);
  const grouped = new Set(
    lostWithSandbox.length >= 2 ? lostWithSandbox.map((input) => input.id) : [],
  );
  const firstGrouped = lostWithSandbox.length >= 2 ? lostWithSandbox[0]!.id : null;
  return (
    <div>
      <p className="mb-2 text-og-xs text-og-fg-subtle">
        {t("sessionChrome.waitingToBeIncludedIn")}
      </p>
      <ul
        className="flex flex-col gap-0.5"
        aria-label={t("sessionChrome.incomingUpdates")}
        data-og-session-chrome-panel="incoming"
      >
        {inputs.map((input) =>
          grouped.has(input.id) ? (
            input.id === firstGrouped ? (
              <CommandResultsRow key={input.id} inputs={lostWithSandbox} onDismiss={onDismiss} />
            ) : null
          ) : (
            <li
              key={input.id}
              className="group flex items-start gap-1.5 rounded-og-sm px-1.5 py-1 transition-colors hover:bg-[var(--_og-session-chrome-row-hover)] hover:og-raised"
            >
              <span
                className={cn(
                  "mt-px shrink-0 rounded-og-md px-1 py-px text-[10px] font-medium leading-4",
                  input.classification === "action_required" || input.classification === "failure"
                    ? "bg-og-status-waiting/12 text-og-status-waiting"
                    : "bg-og-surface-3/80 text-og-fg-muted",
                )}
              >
                {pendingKindLabel(t, input)}
              </span>
              <div className="min-w-0 flex-1">
                <p className="break-words text-og-xs leading-4 text-og-fg">{input.summary}</p>
                <ChildSessionLink
                  kind={input.kind}
                  sourceId={input.sourceId}
                  onOpenSession={onOpenSession}
                />
              </div>
              {onDismiss ? (
                <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100 max-sm:opacity-100">
                  <IconAction
                    label={t("sessionChrome.dismissIncomingPendingkindlabel", {
                      pendingKindLabel: pendingKindLabel(t, input),
                    })}
                    tip="Dismiss"
                    onClick={() => onDismiss(input.id)}
                    danger
                  >
                    <Trash2Icon className="size-3" />
                  </IconAction>
                </div>
              ) : null}
            </li>
          ),
        )}
      </ul>
    </div>
  );
}

export function WaitPanel({ view }: { view: SessionChromeWaitPresentation }) {
  const t = useOpenGeniText();
  return (
    <div className="space-y-1" data-og-session-chrome-panel="wait">
      <p className="text-og-sm leading-5 text-og-fg">{view.headline}</p>
      <p className="text-og-xs leading-4 text-og-fg-muted">{view.detail}</p>
      {view.verboseReason ? (
        <details className="text-og-xs text-og-fg-muted">
          <summary className="cursor-pointer">{t("sessionChrome.waitDetails")}</summary>
          <p className="mt-1 max-h-32 overflow-y-auto whitespace-pre-wrap break-words">
            {view.verboseReason}
          </p>
        </details>
      ) : null}
    </div>
  );
}

export function GoalPanel({
  goal,
  state,
  elapsed,
  readOnly,
}: {
  goal: UseGoalResult;
  state: GoalPillState;
  elapsed: string | null;
  readOnly: boolean;
}) {
  const t = useOpenGeniText();
  const formatError = useErrorMessage();
  const record = goal.goal;
  if (!record) return null;
  const canToggle =
    !readOnly &&
    state !== "session_failed" &&
    (record.status === "active" || record.status === "paused");
  const explanation = sessionChromeGoalPillExplanation(t, state, record);

  return (
    <div className="space-y-1.5" data-og-session-chrome-panel="goal">
      <div className="flex flex-wrap items-center gap-1.5 text-[10px] font-medium uppercase tracking-wider text-og-fg-subtle">
        <span>{sessionChromeGoalPillLabel(t, state, record)}</span>
        {elapsed ? (
          <span className="tabular-nums normal-case tracking-normal text-og-fg-muted">
            {t("sessionChrome.createdElapsedAgo", { elapsed })}
          </span>
        ) : null}
        <span className="normal-case tracking-normal text-og-fg-muted">· v{record.version}</span>
      </div>
      <p className="text-og-sm leading-5 text-og-fg">{record.text}</p>
      {record.successCriteria ? (
        <p className="text-og-xs leading-4 text-og-fg-muted">
          <span className="font-medium text-og-fg">{t("sessionChrome.doneWhen")}</span>{" "}
          {record.successCriteria}
        </p>
      ) : null}
      {explanation ? (
        <p
          data-og-session-chrome-goal-explanation
          className="text-og-xs leading-4 text-og-fg-muted"
        >
          {explanation}
        </p>
      ) : null}
      {record.continuation?.lastError ? (
        <p className="rounded-og-sm bg-og-status-waiting/10 px-1.5 py-1 text-og-xs leading-4 text-og-status-waiting">
          {formatError(record.continuation.lastError)}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center justify-between gap-1.5 pt-0.5">
        <div className="flex flex-wrap gap-1 text-[10px] text-og-fg-muted">
          <span className="rounded-og-md bg-og-surface-3/70 px-1 py-px">
            {t("sessionChrome.autocontinuationsConsecutiveUnattendedContinues", {
              autoContinuations: record.autoContinuations,
            })}
          </span>
          <span className="rounded-og-md bg-og-surface-3/70 px-1 py-px">
            {t("sessionChrome.noprogressstreakStalled", {
              noProgressStreak: record.noProgressStreak,
            })}
          </span>
        </div>
        {!readOnly ? (
          <div className="flex items-center gap-0.5">
            {canToggle ? (
              <button
                type="button"
                disabled={goal.updating}
                aria-label={
                  record.status === "paused"
                    ? t("sessionChrome.resumeGoal")
                    : t("sessionChrome.pauseGoal")
                }
                onClick={() =>
                  void (record.status === "paused"
                    ? goal.resume()
                    : goal.pause("Paused from session chrome"))
                }
                className="inline-flex h-6 items-center gap-1 rounded-og-sm px-1.5 text-og-xs font-medium text-og-fg-muted outline-hidden pointer-coarse:h-9 transition-colors hover:bg-og-surface-3/70 hover:text-og-fg focus-visible:ring-2 focus-visible:ring-og-accent/40 disabled:opacity-50"
              >
                {goal.updating ? (
                  <Loader2Icon className="size-3 animate-og-spin" />
                ) : record.status === "paused" ? (
                  <PlayIcon className="size-3" />
                ) : (
                  <PauseIcon className="size-3" />
                )}
                <StableLabel>
                  {record.status === "paused"
                    ? t("sessionChrome.resume")
                    : t("sessionChrome.pause")}
                </StableLabel>
              </button>
            ) : null}
            <button
              type="button"
              disabled={goal.updating}
              aria-label={t("sessionChrome.clearGoal")}
              onClick={() => void goal.deleteGoal()}
              className="inline-flex h-6 items-center gap-1 rounded-og-sm px-1.5 text-og-xs font-medium text-og-fg-subtle outline-hidden pointer-coarse:h-9 transition-colors hover:bg-og-surface-3/70 hover:text-og-danger focus-visible:ring-2 focus-visible:ring-og-accent/40 disabled:opacity-50"
            >
              <Trash2Icon className="size-3" />
              {t("sessionChrome.clear")}
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
