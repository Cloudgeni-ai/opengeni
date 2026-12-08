// DEV-only full-height preview of the session column: the production
// MessageTimeline, the status row above the composer and the composer, with
// the same wrappers as the session route.
// Open: http://127.0.0.1:3000/dev/composer-stack?state=all&theme=dark
//   state = idle | running | paused | waiting | all   (all = waiting + command + goal + attachment)
//   theme = dark | light
//   desktop = macos | windows   (the desktop shell's platform attribute)
//   skill = new | update | remove   (a pending Skill review after the last message)
//   goal = done   (a completed goal)
//   scenario = a lab scenario id for the idle timeline (default long), e.g. history
//   case = goal | waiting | queued | done   (the line on the composer's edge; see previewCase)
//   layout = before   (today's row above the composer, with the wait chip)
// Screenshots and measurements for the composer-stack design review use this page.
import * as OpenGeni from "@opengeni/react";
import {
  MessageTimeline,
  SessionChrome,
  timelineLivePause,
  type AgentMessageItem,
  type ComposerState,
  type UserMessageItem,
} from "@opengeni/react";
import MessageActions from "@opengeni/react/app/components/session/message-actions";
import type { SessionEvent } from "@opengeni/sdk";
import { labScenarios, type LabScenarioId } from "@opengeni/react/testing";
import { useMemo } from "react";

import { galleryQueue, galleryTurn, idleComposer } from "@/dev/composer-chrome-fixtures";

import {
  PREVIEW_PAUSED_AT,
  PreviewComposer,
  previewAttachments,
  previewCase,
  previewGoal,
  previewSession,
  previewState,
  useInteractivePreview,
  usePreviewTheme,
} from "./preview-fixtures";
import { PreviewSkillReview, previewSkillReview } from "./skill-review-fixture";

export function ComposerStackPreviewRoute() {
  usePreviewTheme();
  const state = previewState();
  const skillReview = previewSkillReview();
  const session = useMemo(() => previewSession(state), [state]);
  const goal = useMemo(() => previewGoal(state), [state]);
  const previewScenario = previewCase();
  // `?layout=before`: today's arrangement, the row above the composer with the wait chip.
  const before = new URLSearchParams(window.location.search).get("layout") === "before";
  const queue = useMemo(
    () =>
      galleryQueue(
        previewScenario === "queued"
          ? {
              queue: [
                galleryTurn(
                  0,
                  "After that, also check the queued-message line on a 390 px phone with the keyboard open.",
                ),
              ],
            }
          : {},
      ),
    [previewScenario],
  );
  const running = session.status === "running";
  // As on the session route: Pause, Queue and Steer while the agent works,
  // and Pause also while a timed wait can wake the chat.
  const fixtureComposer = useMemo<ComposerState>(
    () => idleComposer({ working: running }),
    [running],
  );
  const fixtureAttachments = useMemo(() => previewAttachments(state === "all"), [state]);
  const { composer, attachments } = useInteractivePreview(fixtureComposer, fixtureAttachments);
  const pendingWake = session.status === "idle" && session.inputWait != null;
  const paused = state === "paused";
  const events = useMemo(() => {
    const requested = new URLSearchParams(window.location.search).get("scenario");
    const scenario = labScenarios().find(
      (entry) =>
        entry.id ===
        (running || paused ? "working" : ((requested as LabScenarioId | null) ?? "long")),
    )!.events;
    return running || paused ? recentWork(scenario, paused) : scenario;
  }, [running, paused]);

  const statusLine = (
    <SessionChrome
      placement={before ? "dock" : "composer"}
      sessionStatus={session.status}
      // Before: the wait leads the row above the composer, as on staging today.
      wait={before && pendingWake ? session.inputWait : null}
      queue={queue}
      composer={composer}
      goal={goal}
      commandsCount={session.backgroundCommandActivity?.count ?? 0}
      commandsPanel={<div className="text-og-xs text-og-fg-muted">bun run build</div>}
    />
  );

  return (
    <main
      className="flex h-dvh w-full flex-col overflow-hidden bg-bg text-fg"
      data-preview-state={state}
    >
      <div data-testid="session-timeline" className="min-h-0 min-w-0 flex-1">
        <MessageTimeline
          className="h-full"
          events={events}
          status={running ? "running" : "idle"}
          pause={timelineLivePause(session.effectiveControl)}
          turnSummary={{ rolling: true }}
          renderMessageActions={renderPreviewMessageActions}
          trailingState={
            <>
              {skillReview ? <PreviewSkillReview kind={skillReview} /> : null}
              {!before && pendingWake && session.inputWait && OpenGeni.SessionWaitLine ? (
                <OpenGeni.SessionWaitLine wait={session.inputWait} />
              ) : null}
            </>
          }
        />
      </div>
      {before ? (
        <div className="mb-1 w-full shrink-0 px-4 has-[>div:empty]:hidden sm:px-6">
          <div className="mx-auto w-full max-w-3xl" data-preview-status="">
            {statusLine}
          </div>
        </div>
      ) : null}
      <div className="shrink-0 px-4 pb-4 sm:px-6">
        <div className="mx-auto w-full max-w-3xl">
          <PreviewComposer
            composer={composer}
            session={session}
            attachments={attachments}
            running={running || pendingWake}
            statusLine={before ? undefined : statusLine}
          />
        </div>
      </div>
    </main>
  );
}

/** The session route's host actions (rate, fork) with a stub client: nothing is sent. */
function renderPreviewMessageActions(item: AgentMessageItem | UserMessageItem) {
  return (
    <MessageActions
      item={item}
      client={{} as never}
      workspaceId="preview"
      sessionId="preview"
      mayRate
      mayFork
      savedSentiment={null}
      onRated={() => undefined}
      onFork={() => undefined}
    />
  );
}

/**
 * The working scenario moved to now: its turn started 2m 14s before the pause
 * (or before now while it runs). Paused, it ends with the events Pause records.
 */
function recentWork(events: SessionEvent[], paused: boolean): SessionEvent[] {
  const started = events.find((event) => event.type === "turn.started")!;
  const turnId = started.turnId ?? null;
  const end = paused ? Date.parse(PREVIEW_PAUSED_AT) : Date.now();
  const shift = end - 134_000 - Date.parse(started.occurredAt);
  const moved = events.map((event) => ({
    ...event,
    occurredAt: new Date(Date.parse(event.occurredAt) + shift).toISOString(),
  }));
  if (!paused) return moved;
  const at = new Date(end).toISOString();
  const next = (type: string, payload: unknown, eventTurnId: string | null) => ({
    ...started,
    id: `${started.sessionId}-pause-${type}`,
    sequence: moved.length + 1,
    type,
    payload,
    turnId: eventTurnId,
    occurredAt: at,
  });
  for (const [type, payload, eventTurnId] of [
    ["session.control.paused", { actor: { kind: "user" }, reason: null, revision: 1 }, null],
    ["agent.toolCall.output", { id: "c4", output: "Interrupted by Pause" }, turnId],
    ["turn.recovery.requested", { reason: "session_pause" }, turnId],
    ["session.status.changed", { status: "idle", reason: "paused_recovery_settled" }, null],
  ] as const)
    moved.push(next(type, payload, eventTurnId));
  return moved;
}
