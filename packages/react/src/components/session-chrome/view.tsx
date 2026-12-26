import {
  ActivityIcon,
  AudioLinesIcon,
  BotIcon,
  Clock3Icon,
  CornerDownRightIcon,
  InboxIcon,
  LayersIcon,
  ListOrderedIcon,
  Loader2Icon,
  MessageCircleQuestionIcon,
  ShieldCheckIcon,
  TargetIcon,
  TerminalIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import {
  type FocusEvent,
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useSteerAllQueued } from "../../hooks/use-steer-all-queued";
import { cn } from "../../lib/cn";
import { useErrorMessage } from "../../lib/error-message";
import { inertProps } from "../../lib/inert";
import { FLOATING_RELEASE_ATTRIBUTE } from "../../lib/phone-touch";
import { useCalmServiceFailure } from "../../lib/use-calm-service-failure";
import { useOpenGeniText } from "../../messages/runtime";
import {
  countAuthoritativeQueuedTurns,
  queuedTurnPresentation,
} from "../../queue-presentation-model";
import { requestQueueDraftEdit } from "../queue-draft-policy";
import { TooltipProvider } from "../tooltip";
import {
  sessionChromeGoalPillExplanation,
  sessionChromeGoalPillLabel,
  sessionChromeGoalPillState,
  sessionChromeInitialActive,
  sessionChromeShouldOfferQueue,
} from "./goal-pill";
import { sessionChromeNeedsYouPresentation } from "./needs-you";
import { GoalPanel, IncomingPanel, WaitPanel, toneClass } from "./panels";
import { IconAction, QueuePanel, QueueSteerTip } from "./queue-panel";
import type { SessionChromeProps, SessionChromeSignalId, SessionChromeSignalTone } from "./types";
import { sessionChromeWaitPresentation, useWaitClock } from "./waiting";

/** Signals grouped behind the Activity button. */
const ACTIVITY_SIGNAL_IDS: readonly SessionChromeSignalId[] = ["incoming", "agents", "commands"];

/**
 * A chip floating over the conversation on a phone: its own pill, matching the
 * timeline's jump buttons.
 */
const FLOATING_PILL_CLASS =
  "pointer-events-auto rounded-full border border-og-border bg-og-surface-3/90 og-raised shadow-og-md backdrop-blur";

function formatCoarseElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(totalSeconds / 86_400);
  const hours = Math.floor((totalSeconds % 86_400) / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

function useLiveElapsed(
  startIso: string | null | undefined,
  live: boolean,
  endIso?: string | null,
) {
  const start = startIso ? Date.parse(startIso) : Number.NaN;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!live) return;
    const id = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(id);
  }, [live]);
  if (!Number.isFinite(start)) return null;
  const end = live ? now : endIso ? Date.parse(endIso) : now;
  return formatCoarseElapsed((Number.isFinite(end) ? end : now) - start);
}

export function SessionChromeView({
  sessionStatus,
  waitingCards,
  needsYou,
  wait,
  queue,
  queueReadOnly = false,
  queueFocusTarget,
  composer,
  onComposerFocus,
  queuedRecall,
  goal,
  agentsPanel,
  commandsPanel,
  commandsCount = 0,
  agentsSignal,
  onDismissIncoming,
  onOpenSession,
  readOnly = false,
  className,
  floatingSignals = false,
  active: activeControlled,
  defaultActive = null,
  onActiveChange,
}: SessionChromeProps) {
  const t = useOpenGeniText();
  const formatError = useErrorMessage();
  // A queue read failing while Opengeni updates is not a queue problem: the
  // hook keeps retrying and the last queue stays on screen. Only a failure
  // that outlasts a normal update (or a definitive one) needs attention.
  const queueLoadCalm = useCalmServiceFailure(queue.error);
  const queueLoadError = queueLoadCalm ? null : queue.error;
  const [activityRequested, setActivityOpen] = useState(
    Boolean(defaultActive && ["incoming", "agents", "commands"].includes(defaultActive)),
  );
  const reactId = useId();
  const panelId = `og-session-chrome-panel-${reactId}`;
  const reduceMotion = useReducedMotion();
  const record = goal?.goal ?? null;
  const incoming = queue.pendingInputs;
  const stoppingKind =
    composer?.stoppingAttempt ??
    (queue.stoppingPreviousAttempt
      ? queue.effectiveControl?.state === "paused"
        ? "current"
        : "previous"
      : null);
  const stopping = stoppingKind !== null;
  const stoppingLabel =
    stoppingKind === "current"
      ? t("sessionChrome.currentWorkStopping")
      : t("sessionChrome.previousWorkStopping");
  const canControlQueue = !readOnly && composer !== undefined;
  const canMutateQueue = canControlQueue && !queueReadOnly;
  const canEditQueue = canMutateQueue && composer?.draftPersistence !== "local";
  // One Send: nothing to choose, so waiting messages offer no Steer.
  const canSteerQueued = canControlQueue && composer?.singleSend !== true;
  const steerAll = useSteerAllQueued(queue, composer?.optimisticMessages, canSteerQueued);
  const { queuedTurns, optimisticQueued, count: steerAllCount } = steerAll;

  const elapsed = useLiveElapsed(record?.createdAt, Boolean(record));
  const goalState = record
    ? sessionChromeGoalPillState(
        record.status,
        record.continuation,
        sessionStatus,
        record.pausedReason,
      )
    : null;
  const waitNow = useWaitClock(wait?.deadlineAt);
  const waitReason = wait?.reason;
  const waitDeadline = wait?.deadlineAt;
  const waitView = useMemo(
    () =>
      waitReason !== undefined && waitDeadline !== undefined
        ? sessionChromeWaitPresentation(
            t,
            { reason: waitReason, deadlineAt: waitDeadline },
            waitNow,
          )
        : null,
    [t, waitReason, waitDeadline, waitNow],
  );
  // Screen readers skip a live region that mounts already filled, and the
  // chrome mounts with the wait when it is the only signal. Fill it after mount.
  const waitLabel = waitView?.label ?? "";
  const [waitAnnouncement, setWaitAnnouncement] = useState("");
  useEffect(() => setWaitAnnouncement(waitLabel), [waitLabel]);

  const initialAuthoritativeQueuedCount = countAuthoritativeQueuedTurns(
    queue.queue,
    queue.mutationFor,
  );
  const [activeUncontrolled, setActiveUncontrolled] = useState<SessionChromeSignalId | null>(() =>
    sessionChromeInitialActive({
      defaultActive,
      authoritativeQueuedCount: initialAuthoritativeQueuedCount,
    }),
  );
  const active = activeControlled !== undefined ? activeControlled : activeUncontrolled;
  const rootRef = useRef<HTMLDivElement>(null);
  const openedQueueTargetRef = useRef<string | null>(null);
  const focusedQueueTargetRef = useRef<string | null>(null);
  const queueTargetKey = queueFocusTarget
    ? `${queueFocusTarget.turnId}:${queueFocusTarget.requestId}`
    : null;
  useEffect(() => {
    if (!queueTargetKey || openedQueueTargetRef.current === queueTargetKey) return;
    openedQueueTargetRef.current = queueTargetKey;
    if (activeControlled === undefined) setActiveUncontrolled("queue");
    onActiveChange?.("queue");
  }, [queueTargetKey, activeControlled, onActiveChange]);
  useEffect(() => {
    if (!queueFocusTarget || active !== "queue" || focusedQueueTargetRef.current === queueTargetKey)
      return;
    const root = rootRef.current;
    if (!root) return;
    const focus = () => {
      const row = Array.from(root.querySelectorAll<HTMLElement>("[data-queue-turn-id]")).find(
        (element) => element.dataset.queueTurnId === queueFocusTarget.turnId,
      );
      if (!row) return false;
      focusedQueueTargetRef.current = queueTargetKey;
      row.focus({ preventScroll: true });
      row.scrollIntoView?.({ block: "nearest" });
      return true;
    };
    if (focus()) return;
    const observer = new MutationObserver(() => {
      if (focus()) observer.disconnect();
    });
    observer.observe(root, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [queueFocusTarget, queueTargetKey, active, queuedTurns]);
  const activityOpen =
    activityRequested || Boolean(active && ["incoming", "agents", "commands"].includes(active));
  const activityVisibleRef = useRef(activityOpen);
  activityVisibleRef.current = activityOpen;
  // Two independent suppressions, both occupancy-scoped:
  // - admission: a live Send while idle must not open a drawer under the pointer
  // - dismiss: closing the queue remembers that session until occupancy drains
  const queueOfferAdmissionSuppressedRef = useRef(
    defaultActive == null && initialAuthoritativeQueuedCount === 0 && optimisticQueued.length > 0,
  );
  const queueOfferDismissedSessionIdsRef = useRef<Set<string>>(new Set());
  const occupancySessionId = queuedTurns[0]?.sessionId ?? null;
  const setActive = (next: SessionChromeSignalId | null) => {
    if (active === "queue" && next === null) {
      if (occupancySessionId) {
        queueOfferDismissedSessionIdsRef.current.add(occupancySessionId);
      } else {
        queueOfferAdmissionSuppressedRef.current = true;
      }
    }
    if (activeControlled === undefined) setActiveUncontrolled(next);
    onActiveChange?.(next);
  };

  const hasCommandsPanel = commandsPanel != null;
  const cardsCount = waitingCards?.count ?? 0;
  const needsKind = needsYou?.kind;
  const needsTitle = needsYou?.title;
  const needsCount = needsYou?.count;
  const needsView = useMemo(
    () =>
      needsKind && needsTitle !== undefined && needsCount !== undefined
        ? sessionChromeNeedsYouPresentation(t, {
            kind: needsKind,
            title: needsTitle,
            count: needsCount,
          })
        : null,
    [t, needsKind, needsTitle, needsCount],
  );
  const signals = useMemo(() => {
    const rows: Array<{
      id: SessionChromeSignalId;
      label: string;
      detail?: string | undefined;
      /** Hover explanation (why paused / held / when the next check is). */
      title?: string | undefined;
      tone: SessionChromeSignalTone;
      icon: ReactNode;
    }> = [];
    if (cardsCount > 0) {
      rows.push({
        id: "cards",
        label: t("decisionCards.chatCards", { count: cardsCount }),
        title: t("decisionCards.chatCardsLabel", { count: cardsCount }),
        tone: "waiting",
        icon: <LayersIcon className="size-3" />,
      });
    }
    if (needsView) {
      rows.push({
        id: "needs",
        label: needsView.label,
        ...(needsView.title ? { detail: needsView.title } : {}),
        title: needsView.accessibleLabel,
        tone: "waiting",
        icon:
          needsKind === "question" ? (
            <MessageCircleQuestionIcon className="size-3" />
          ) : (
            <ShieldCheckIcon className="size-3" />
          ),
      });
    }
    if (waitView) {
      rows.push({
        id: "wait",
        label: waitView.headline,
        detail: waitView.due ? t("sessionChrome.waitDue") : waitView.clock,
        title: waitView.label,
        tone: "neutral",
        icon: <Clock3Icon className="size-3" />,
      });
    }
    if (incoming.length > 0) {
      const detail = incoming[0]?.summary;
      rows.push({
        id: "incoming",
        label: `${incoming.length} in`,
        ...(detail ? { detail } : {}),
        tone: incoming.some(
          (item) => item.classification === "action_required" || item.classification === "failure",
        )
          ? "waiting"
          : "neutral",
        icon: <InboxIcon className="size-3" />,
      });
    }
    const queuedCount = queuedTurns.length + optimisticQueued.length;
    const queueProblem = queue.mutationError ?? queueLoadError;
    if (queuedCount > 0 || queueProblem) {
      const presentations = queuedTurns.map((turn) => queuedTurnPresentation(t, turn));
      const first = presentations[0];
      const allVoiceRequests =
        optimisticQueued.length === 0 &&
        presentations.length > 0 &&
        presentations.every(({ kind }) => kind === "realtime_voice");
      const onlyVoiceHandoff =
        optimisticQueued.length === 0 &&
        presentations.length === 1 &&
        first?.kind === "realtime_voice_handoff";
      const voiceOnly = allVoiceRequests || onlyVoiceHandoff;
      const detail = queueProblem
        ? queue.mutationError
          ? t("sessionChrome.actionNotConfirmed")
          : t("sessionChrome.queueUnavailable2")
        : (first?.text ?? optimisticQueued[0]?.text);
      rows.push({
        id: "queue",
        label: queueProblem
          ? queuedCount > 0
            ? t("sessionChrome.queuedcountQueuedNeedsAttention", { queuedCount })
            : t("sessionChrome.queueNeedsAttention")
          : allVoiceRequests
            ? queuedCount === 1
              ? t("sessionChrome.voiceRequestQueued")
              : t("sessionChrome.queuedcountVoiceRequestsQueued", { queuedCount })
            : onlyVoiceHandoff
              ? t("sessionChrome.voiceHandoffQueued")
              : t("sessionChrome.queuedPromptCount", { count: queuedCount }),
        ...(detail ? { detail } : {}),
        tone: queueProblem ? "waiting" : "neutral",
        icon: queueProblem ? (
          <TriangleAlertIcon className="size-3" />
        ) : voiceOnly ? (
          <AudioLinesIcon className="size-3" />
        ) : (
          <ListOrderedIcon className="size-3" />
        ),
      });
    }
    if (record && goalState) {
      const waiting =
        goalState === "waiting" ||
        goalState === "blocked" ||
        goalState === "session_failed" ||
        goalState === "held" ||
        goalState === "paused";
      const explanation = sessionChromeGoalPillExplanation(t, goalState, record);
      rows.push({
        id: "goal",
        label: sessionChromeGoalPillLabel(t, goalState, record),
        detail: elapsed ? `${elapsed} · ${record.text}` : record.text,
        ...(explanation ? { title: explanation } : {}),
        tone: waiting
          ? "waiting"
          : goalState === "pursuing" || goalState === "scheduled"
            ? "accent"
            : "neutral",
        icon: <TargetIcon className="size-3" />,
      });
    }
    if (agentsSignal && agentsSignal.count > 0) {
      const detail = agentsSignal.detail;
      rows.push({
        id: "agents",
        label: t("counts.agents", { count: agentsSignal.count }),
        ...(detail ? { detail } : {}),
        tone: agentsSignal.tone ?? "neutral",
        icon: <BotIcon className="size-3" />,
      });
    }
    if (commandsCount > 0 || (active === "commands" && hasCommandsPanel)) {
      rows.push({
        id: "commands",
        label:
          commandsCount > 0
            ? t("counts.commands", { count: commandsCount })
            : t("sessionChrome.commands2"),
        tone: commandsCount > 0 ? "running" : "neutral",
        icon: <TerminalIcon className="size-3" />,
      });
    }
    return rows;
  }, [
    cardsCount,
    commandsCount,
    hasCommandsPanel,
    active,
    agentsSignal,
    elapsed,
    goalState,
    incoming,
    needsKind,
    needsView,
    optimisticQueued,
    queueLoadError,
    queue.mutationError,
    queuedTurns,
    record,
    t,
    waitView,
  ]);

  const optimisticQueueKeys = optimisticQueued.map((message) => message.clientEventId).join(",");
  const previousOptimisticQueueKeys = useRef(optimisticQueueKeys);
  const [queueArrivalNonce, setQueueArrivalNonce] = useState(0);
  useEffect(() => {
    const previous = new Set(previousOptimisticQueueKeys.current.split(",").filter(Boolean));
    const arrived = optimisticQueued.some((message) => !previous.has(message.clientEventId));
    previousOptimisticQueueKeys.current = optimisticQueueKeys;
    if (!arrived) return;
    // Queue admission must not move the conversation or open a drawer beneath
    // the pointer. A stable, paint-only receipt on the queue chip communicates
    // destination without participating in layout.
    setQueueArrivalNonce((current) => current + 1);
    if (activeControlled === undefined && active === null) {
      queueOfferAdmissionSuppressedRef.current = true;
    }
  }, [active, activeControlled, optimisticQueueKeys, optimisticQueued]);
  const queueOccupied = queuedTurns.length > 0 || optimisticQueued.length > 0;
  useEffect(() => {
    if (queueOccupied) return;
    // A later wave may offer again. A prior session's dismiss must not stick
    // after this instance has actually gone empty.
    queueOfferAdmissionSuppressedRef.current = false;
    queueOfferDismissedSessionIdsRef.current.clear();
  }, [queueOccupied]);
  const queueOfferSuppressed =
    queueOfferAdmissionSuppressedRef.current ||
    (occupancySessionId != null &&
      queueOfferDismissedSessionIdsRef.current.has(occupancySessionId));
  useEffect(() => {
    if (
      !sessionChromeShouldOfferQueue({
        controlled: activeControlled !== undefined,
        active,
        activityOpen,
        authoritativeQueuedCount: queuedTurns.length,
        suppressed: queueOfferSuppressed,
      })
    ) {
      return;
    }
    if (activeControlled === undefined) setActiveUncontrolled("queue");
    onActiveChange?.("queue");
  }, [
    active,
    activeControlled,
    activityOpen,
    occupancySessionId,
    onActiveChange,
    queueOfferSuppressed,
    queuedTurns.length,
  ]);
  const [replaceDraftFor, setReplaceDraftFor] = useState<string | null>(null);

  const chipRefs = useRef<Partial<Record<SessionChromeSignalId, HTMLButtonElement | null>>>({});
  const activityRef = useRef<HTMLButtonElement | null>(null);
  // Moving between the floating lane and the row remounts Goal and Activity;
  // the control that had focus keeps it in its new place.
  const focusedControlRef = useRef<SessionChromeSignalId | "activity" | null>(null);
  const trackControlFocus = (id: SessionChromeSignalId | "activity") => ({
    onFocus: () => {
      focusedControlRef.current = id;
    },
    onBlur: (event: FocusEvent<HTMLButtonElement>) => {
      const node = event.currentTarget;
      // A control blurring because it left the page keeps its claim.
      queueMicrotask(() => {
        if (node.isConnected && focusedControlRef.current === id) focusedControlRef.current = null;
      });
    },
  });
  useLayoutEffect(() => {
    const id = focusedControlRef.current;
    focusedControlRef.current = null;
    if (id === null) return;
    const current = document.activeElement;
    if (current && current !== document.body) return;
    const target = id === "activity" ? activityRef.current : chipRefs.current[id];
    target?.focus({ preventScroll: true });
  }, [floatingSignals]);
  const railRef = useRef<HTMLDivElement | null>(null);
  const [pill, setPill] = useState({ left: 0, top: 0, width: 0, height: 0, opacity: 0 });

  const signalIds = signals.map((signal) => signal.id).join(",");
  useEffect(() => {
    if (!signals.some((signal) => ["incoming", "agents", "commands"].includes(signal.id)))
      setActivityOpen(false);
  }, [signals]);
  useEffect(() => {
    if (active && !signalIds.split(",").includes(active)) {
      if (activeControlled === undefined) setActiveUncontrolled(null);
      onActiveChange?.(null);
    }
  }, [active, activeControlled, onActiveChange, signalIds]);

  useEffect(() => {
    if (active !== "queue" || !replaceDraftFor) return;
    if (!canEditQueue || !queuedTurns.some((turn) => turn.id === replaceDraftFor)) {
      setReplaceDraftFor(null);
    }
  }, [active, canEditQueue, queuedTurns, replaceDraftFor]);

  useEffect(() => {
    const rail = railRef.current;
    const measure = () => {
      if (!rail || !active) {
        setPill((prev) => (prev.opacity === 0 ? prev : { ...prev, opacity: 0 }));
        return;
      }
      const chip = chipRefs.current[active];
      // A floating chip carries its own selected pill.
      if (!chip || !rail.contains(chip)) {
        setPill((prev) => ({ ...prev, opacity: 0 }));
        return;
      }
      // Measure against the chip's own box so a wrapped multi-row rail never
      // stretches the highlight into a tall stripe across every signal.
      const railBox = rail.getBoundingClientRect();
      const chipBox = chip.getBoundingClientRect();
      setPill({
        left: chipBox.left - railBox.left,
        top: chipBox.top - railBox.top,
        width: chipBox.width,
        height: chipBox.height,
        opacity: 1,
      });
    };
    measure();
    if (!rail) return;
    const observer = new ResizeObserver(measure);
    observer.observe(rail);
    for (const chip of Object.values(chipRefs.current)) {
      if (chip) observer.observe(chip);
    }
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [active, signals, floatingSignals]);

  const open = active !== null;
  // Collapsed queue chip shows the latest queued message so a Send that lands
  // in the queue is visible without opening the list. Its Steer sends every
  // waiting message, including ones the server has not confirmed yet.
  const latestOptimisticQueued = optimisticQueued[optimisticQueued.length - 1];
  const latestQueuedTurn = queuedTurns[queuedTurns.length - 1];
  const queuePeek: {
    text: string | null;
  } | null =
    queueLoadError || queue.mutationError
      ? null
      : latestOptimisticQueued
        ? { text: latestOptimisticQueued.text.trim() || null }
        : latestQueuedTurn
          ? { text: queuedTurnPresentation(t, latestQueuedTurn).text.trim() || null }
          : null;

  if (signals.length === 0 && !stopping) return null;

  const shellDuration = reduceMotion ? 0 : 0.22;
  const crossfadeDuration = reduceMotion ? 0 : 0.18;
  const ease = [0.22, 1, 0.36, 1] as const;

  const panelBody =
    active === "incoming" ? (
      <IncomingPanel
        inputs={incoming}
        onDismiss={onDismissIncoming}
        onOpenSession={onOpenSession}
      />
    ) : active === "queue" ? (
      <QueuePanel
        turns={queuedTurns}
        optimistic={optimisticQueued}
        loadError={queueLoadError}
        mutationError={queue.mutationError}
        onRefresh={queue.refresh}
        onClearMutationError={queue.clearMutationError}
        onRetryOptimistic={composer?.retryOptimisticMessage}
        onRestoreOptimistic={composer?.restoreOptimisticMessage}
        onRemoveOptimistic={composer?.removeOptimisticMessage}
        readOnly={!canControlQueue}
        mutationFor={queue.mutationFor}
        upRecallTurnId={canEditQueue ? (queuedRecall?.turnId ?? null) : null}
        replaceDraftFor={canEditQueue ? replaceDraftFor : null}
        onCancelReplace={() => setReplaceDraftFor(null)}
        onConfirmReplace={
          canEditQueue && composer && replaceDraftFor
            ? () => {
                const turnId = replaceDraftFor;
                setReplaceDraftFor(null);
                void (async () => {
                  const checkedOut = await queue.editTurn(turnId, {
                    expectedDraftRevision: composer.draftRevision,
                    replaceDraft: true,
                  });
                  if (checkedOut) {
                    composer.applyDraft(checkedOut);
                    onComposerFocus?.();
                  }
                })();
              }
            : undefined
        }
        onEdit={
          canEditQueue && composer
            ? (turn) => {
                requestQueueDraftEdit(
                  composer,
                  () => setReplaceDraftFor(turn.id),
                  () => {
                    void (async () => {
                      const checkedOut = await queue.editTurn(turn.id, {
                        expectedDraftRevision: composer.draftRevision,
                        replaceDraft: false,
                      });
                      if (checkedOut) {
                        composer.applyDraft(checkedOut);
                        onComposerFocus?.();
                      }
                    })();
                  },
                );
              }
            : undefined
        }
        onSteer={
          canSteerQueued
            ? (turnId) => {
                void queue.steerTurn(turnId);
              }
            : undefined
        }
        onRemove={
          canMutateQueue
            ? (turnId) => {
                void queue.removeTurn(turnId);
              }
            : undefined
        }
        onMove={
          canMutateQueue
            ? (turnId, beforeTurnId) => {
                void queue.moveTurn(turnId, beforeTurnId);
              }
            : undefined
        }
      />
    ) : active === "wait" && waitView ? (
      <WaitPanel view={waitView} />
    ) : active === "goal" && record && goalState && goal ? (
      <GoalPanel goal={goal} state={goalState} elapsed={elapsed} readOnly={readOnly} />
    ) : active === "commands" ? (
      <div data-og-session-chrome-panel="commands">{commandsPanel}</div>
    ) : active === "agents" ? (
      <div data-og-session-chrome-panel="agents">
        {agentsPanel ?? (
          <p className="text-og-xs text-og-fg-muted">{t("sessionChrome.noAgentDetails")}</p>
        )}
      </div>
    ) : null;

  const hasActivity = signals.some((signal) => ACTIVITY_SIGNAL_IDS.includes(signal.id));
  // On a phone the cards, the goal and Activity float over the conversation;
  // the rest (and every panel) stays in the row.
  const floats = (signal: (typeof signals)[number]) =>
    signal.id === "cards" || signal.id === "goal";
  const rowSignals = signals.filter(
    (signal) => !ACTIVITY_SIGNAL_IDS.includes(signal.id) && !(floatingSignals && floats(signal)),
  );
  const laneSignals = floatingSignals ? signals.filter(floats) : [];
  const showFloatingLane = floatingSignals && (laneSignals.length > 0 || hasActivity);
  const rowHasChips = rowSignals.length > 0 || stopping || (hasActivity && !floatingSignals);
  // In the row only for the cards, Goal and Activity: floating them would remove the rail
  // and the frame's border.
  const railReleasedByFloating =
    !floatingSignals &&
    !stopping &&
    signals.every((signal) => floats(signal) || ACTIVITY_SIGNAL_IDS.includes(signal.id));

  const renderSignal = (signal: (typeof signals)[number], floating = false) => {
    // These have no panel: they show the cards, or the card itself.
    const opensCard = signal.id === "cards" || signal.id === "needs";
    const selected = !opensCard && active === signal.id;
    return (
      <div
        key={signal.id}
        role="group"
        aria-label={
          signal.id === "queue"
            ? t("sessionChrome.queuedMessagesAndActions")
            : signal.id === "goal"
              ? t("sessionChrome.goalAndActions")
              : signal.id === "wait"
                ? t("sessionChrome.waitStatus")
                : signal.label
        }
        className={cn(
          "group/signal relative z-[1] inline-flex min-w-0 max-w-full items-center",
          // The wait reason gives way first; short chips keep their size. A
          // floating goal truncates so Activity stays clear of the jump buttons.
          signal.id === "cards" || (signal.id === "goal" && !floating && cardsCount === 0)
            ? "shrink-0"
            : "shrink",
          // Beside the cards chip the goal's state gives way too, but after the
          // others, and how much is queued stays readable.
          cardsCount > 0 && !floating && signal.id === "goal" && "min-w-17",
          cardsCount > 0 &&
            !floating &&
            (signal.id === "queue" || signal.id === "wait") &&
            "min-w-21 shrink-[9999]",
          // What waits here on somebody else is at least its icon.
          cardsCount > 0 && signal.id === "needs" && "min-w-7 shrink-[9999]",
          floating ? FLOATING_PILL_CLASS : "rounded-og-md",
          selected && (floating ? "border-og-border-strong bg-og-surface-3" : "bg-og-surface-3"),
        )}
      >
        <button
          type="button"
          ref={(node) => {
            chipRefs.current[signal.id] = node;
          }}
          {...trackControlFocus(signal.id)}
          aria-expanded={opensCard ? undefined : selected}
          aria-controls={opensCard ? undefined : panelId}
          aria-label={
            opensCard
              ? signal.title
              : signal.id === "goal"
                ? t("sessionChrome.goalValue", {
                    value: goalState === "pursuing" ? t("sessionChrome.running") : signal.label,
                  })
                : selected
                  ? t("sessionChrome.closeLabel", { label: signal.label })
                  : signal.id === "wait" && waitView
                    ? waitView.label
                    : undefined
          }
          data-testid={`session-chrome-${signal.id}`}
          data-og-session-chrome-signal={signal.id}
          title={signal.title ?? signal.label}
          onClick={() => {
            if (opensCard) {
              (signal.id === "cards" ? waitingCards : needsYou)?.onOpen();
              return;
            }
            setActivityOpen(false);
            setActive(selected ? null : signal.id);
          }}
          className={cn(
            "group relative z-[1] inline-flex min-w-0 min-h-[var(--og-session-chrome-chip-min-height)] max-w-full items-center gap-1.5 py-1 text-left text-og-xs outline-hidden",
            // Coarse pointers keep a 44px target (session-pins acceptance)
            // through an invisible hit area, so the row itself stays slim. A
            // floating chip is 30px inside its 1px pill border: 32px like the
            // jump buttons, with 7px of hit area above and below.
            floating
              ? "min-h-7.5 rounded-full focus-visible:ring-2 focus-visible:ring-og-accent/40 pointer-coarse:before:-inset-y-[7px]"
              : "rounded-og-md pointer-coarse:min-h-8 pointer-coarse:before:-inset-y-1.5",
            "pointer-coarse:before:absolute pointer-coarse:before:inset-x-0 pointer-coarse:before:content-['']",
            "transition-colors duration-150 motion-reduce:transition-none",
            "hover:bg-og-surface-2/70 hover:text-og-fg focus-visible:bg-og-surface-3/50",
            selected ? "text-og-fg" : "text-og-fg-muted",
          )}
          style={{
            paddingInline: "var(--og-session-chrome-chip-pad-x)",
          }}
        >
          {signal.id === "queue" && queueArrivalNonce > 0 && !reduceMotion ? (
            <motion.span
              key={queueArrivalNonce}
              aria-hidden="true"
              data-testid="session-chrome-queue-arrival"
              className="pointer-events-none absolute inset-0 rounded-og-md bg-og-accent-soft"
              initial={{ opacity: 0 }}
              animate={{ opacity: [0, 0.38, 0] }}
              transition={{ duration: 0.72, times: [0, 0.18, 1], ease }}
            />
          ) : null}
          <span className={cn("shrink-0", toneClass(signal.tone, selected))}>{signal.icon}</span>
          <span
            className={cn(
              signal.id === "wait" ? "text-og-fg" : "font-medium text-og-fg",
              (signal.id === "queue" && queuePeek?.text && !selected) ||
                (opensCard && signal.detail && cardsCount === 0)
                ? "shrink-0"
                : "min-w-0 truncate",
            )}
          >
            {signal.id === "goal"
              ? // Held for the agent's own wait: the wait signal already
                // says why, so the goal chip only names itself.
                waitView && goalState === "held"
                ? t("sessionChrome.goal")
                : `${t("sessionChrome.goalPrefix")} ${
                    goalState === "pursuing" ? t("sessionChrome.running") : signal.label
                  }`
              : signal.id === "queue"
                ? queueLoadError || queue.mutationError
                  ? signal.label
                  : t("sessionChrome.queuedCount", {
                      count: queuedTurns.length + optimisticQueued.length,
                    })
                : signal.label}
          </span>
          {signal.id === "wait" && signal.detail ? (
            <span className="shrink-0 tabular-nums text-og-fg-subtle">{signal.detail}</span>
          ) : null}
          {opensCard && signal.detail ? (
            <span
              className={cn("min-w-0 truncate text-og-fg-muted", cardsCount > 0 && "shrink-[9999]")}
            >
              {signal.detail}
            </span>
          ) : null}
          {signal.id === "queue" && queuePeek?.text && !selected ? (
            <AnimatePresence initial={false} mode="popLayout">
              <motion.span
                key={queuePeek.text}
                data-testid="session-chrome-queue-peek"
                className="min-w-0 max-w-[min(24rem,60vw)] truncate text-og-fg-muted"
                initial={reduceMotion ? false : { opacity: 0, y: 3 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, transition: { duration: crossfadeDuration } }}
                transition={{ duration: crossfadeDuration, ease }}
              >
                {queuePeek.text}
              </motion.span>
            </AnimatePresence>
          ) : null}
        </button>
        {signal.id === "queue" && canSteerQueued && queuePeek && !selected ? (
          <div className="flex shrink-0 items-center pr-1 pl-0.5">
            <IconAction
              label={
                steerAllCount > 1
                  ? t("sessionChrome.steerAllQueuedMessages", {
                      count: steerAllCount,
                    })
                  : t("sessionChrome.steerLatestQueuedMessage")
              }
              analyticsAction="steer"
              text={
                steerAllCount > 1
                  ? t("sessionChrome.steerCount", { count: steerAllCount })
                  : t("sessionChrome.steer")
              }
              tip={<QueueSteerTip several={steerAllCount > 1} />}
              disabled={steerAll.disabled}
              onClick={steerAll.steer}
            >
              {steerAll.pending ? (
                <Loader2Icon className="size-3 animate-og-spin" />
              ) : (
                <CornerDownRightIcon className="size-3" />
              )}
            </IconAction>
          </div>
        ) : null}
      </div>
    );
  };
  const renderActivity = (floating = false) => (
    <button
      type="button"
      ref={activityRef}
      {...trackControlFocus("activity")}
      aria-label={t("sessionChrome.sessionActivity")}
      aria-describedby={commandsCount > 0 ? `${panelId}-commands-count` : undefined}
      title={
        activityOpen ? t("sessionChrome.closeActivity") : t("sessionChrome.inboxAgentsAndCommands")
      }
      aria-controls={panelId}
      aria-expanded={activityOpen}
      onClick={() => {
        setActivityOpen(!activityOpen);
        setActive(
          activityOpen
            ? null
            : commandsCount > 0 && hasCommandsPanel
              ? "commands"
              : (signals.find((signal) => ["incoming", "agents", "commands"].includes(signal.id))
                  ?.id ?? null),
        );
      }}
      className={cn(
        "relative inline-flex min-h-[var(--og-session-chrome-chip-min-height)] shrink-0 items-center justify-center gap-1.5 text-og-xs transition-colors outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent/40",
        // Floating: a 32px circle (an oval once it counts commands), like the
        // jump buttons, with 7px of invisible hit area all round for 44px.
        floating
          ? `${FLOATING_PILL_CLASS} min-h-8 min-w-8 px-2 pointer-coarse:before:absolute pointer-coarse:before:-inset-[7px] pointer-coarse:before:content-['']`
          : // 44px coarse target without a taller row (see the signal chips).
            "rounded-og-md px-2 pointer-coarse:min-h-8 pointer-coarse:min-w-11 pointer-coarse:before:absolute pointer-coarse:before:inset-x-0 pointer-coarse:before:-inset-y-1.5 pointer-coarse:before:content-['']",
        // A stopping status before it takes the free space instead.
        !stopping && !floating && "ml-auto",
        activityOpen
          ? floating
            ? "border-og-border-strong bg-og-surface-3 text-og-fg"
            : "bg-og-surface-3 text-og-fg"
          : floating
            ? "text-og-fg-muted hover:text-og-fg"
            : "text-og-fg-muted hover:bg-og-surface-2 hover:text-og-fg",
      )}
    >
      <ActivityIcon className="size-3.5" />
      <span className="sr-only">{t("sessionChrome.activity")}</span>
      {commandsCount > 0 ? (
        <>
          <span
            aria-hidden="true"
            className="size-1.5 shrink-0 animate-og-pulse rounded-full bg-og-fg-muted motion-reduce:animate-none"
          />
          <span id={`${panelId}-commands-count`}>
            {t("sessionChrome.commands", { count: commandsCount })}
          </span>
        </>
      ) : null}
      {incoming.length > 0 ? <span className="size-1.5 rounded-full bg-og-accent" /> : null}
    </button>
  );

  return (
    <TooltipProvider delayDuration={300}>
      <div
        className={cn("og-session-chrome og-root w-full", className)}
        data-testid="session-chrome"
        ref={rootRef}
        data-og-session-chrome=""
        data-og-session-chrome-open={open ? "true" : "false"}
      >
        {/* The wait chip is a button; announce when the agent starts waiting or its check is due. */}
        <span className="sr-only" role="status" aria-live="polite">
          {waitAnnouncement}
        </span>
        {showFloatingLane ? (
          <div
            // Over the conversation just above the status row, left-aligned;
            // the timeline's jump buttons keep the right edge. 7px up: where
            // the chips sat in their own row (its 6px coarse padding and 1px
            // frame), so floating never lifts them. Only the pills take
            // touches, so the reader can still scroll between them.
            data-og-session-chrome-floating=""
            className="pointer-events-none absolute bottom-full left-0 z-20 mb-1.75 flex max-w-[calc(100%-3.5rem)] items-center gap-2"
          >
            {laneSignals.map((signal) => renderSignal(signal, true))}
            {hasActivity ? renderActivity(true) : null}
          </div>
        ) : null}
        <div
          className={cn(
            "relative overflow-hidden",
            // Nothing left in the row on a phone: no frame line either.
            rowHasChips && "border",
            "transition-[background-color,border-color,box-shadow] motion-reduce:transition-none",
          )}
          style={{
            borderRadius: "var(--_og-session-chrome-radius)",
            background: "transparent",
            borderColor: "transparent",
            boxShadow: "none",
            transitionDuration: "var(--og-session-chrome-duration)",
            transitionTimingFunction: "var(--_og-session-chrome-ease)",
          }}
        >
          {rowHasChips ? (
            <div
              // The frame clips its children. On coarse pointers the rail leaves
              // room for the chips' invisible hit areas so each stays a 44px target.
              data-og-session-chrome-rail=""
              {...(railReleasedByFloating ? { [FLOATING_RELEASE_ATTRIBUTE]: "" } : {})}
              className="relative py-[var(--og-session-chrome-rail-pad)] pointer-coarse:py-1.5"
              style={{
                paddingLeft: "var(--og-session-chrome-rail-pad)",
                paddingRight: "var(--og-session-chrome-rail-pad)",
              }}
            >
              <div
                ref={railRef}
                className="relative flex flex-nowrap items-center"
                style={{
                  gap: "6px",
                }}
              >
                <motion.div
                  aria-hidden
                  className="pointer-events-none absolute left-0 top-0 rounded-og-md"
                  style={{
                    background: "var(--_og-session-chrome-highlight)",
                    boxShadow: "inset 0 0 0 1px var(--_og-session-chrome-highlight-ring)",
                  }}
                  initial={false}
                  animate={{
                    x: pill.left,
                    y: pill.top,
                    width: pill.width,
                    height: pill.height,
                    opacity: pill.opacity,
                  }}
                  transition={{ duration: shellDuration, ease }}
                />
                {rowSignals.map((signal) => renderSignal(signal))}
                {stopping ? (
                  // Beside Activity at the rail's end, on one line. In a full rail
                  // its words give way first so other chips keep their size; the
                  // spinner always stays.
                  <span
                    role="status"
                    aria-live="polite"
                    title={stoppingLabel}
                    className="ml-auto inline-flex min-h-[var(--og-session-chrome-chip-min-height)] min-w-6 shrink-[9999] items-center gap-1.5 px-1.5 text-og-xs whitespace-nowrap text-og-fg-muted"
                    data-testid="session-chrome-stopping"
                  >
                    <Loader2Icon
                      aria-hidden="true"
                      className="size-3 shrink-0 animate-og-spin motion-reduce:animate-none"
                    />
                    <span className="min-w-0 truncate">{stoppingLabel}</span>
                  </span>
                ) : null}
                {hasActivity && !floatingSignals ? renderActivity() : null}
              </div>
            </div>
          ) : null}

          <AnimatePresence initial={false}>
            {activityOpen ? (
              <motion.div
                key="activity-tabs"
                initial={{ height: 0, opacity: 0 }}
                animate={{ height: "auto", opacity: 1 }}
                exit={{ height: 0, opacity: 0 }}
                transition={{ duration: shellDuration, ease }}
                style={{ overflow: "hidden" }}
              >
                <div className="mt-1 flex items-center gap-1 rounded-t-og-lg bg-og-surface-2/50 px-2 py-1">
                  {signals
                    .filter((signal) => ["incoming", "agents", "commands"].includes(signal.id))
                    .map((signal) => (
                      <button
                        key={signal.id}
                        type="button"
                        aria-expanded={active === signal.id}
                        onClick={() => {
                          if (activityVisibleRef.current) setActive(signal.id);
                        }}
                        className={cn(
                          "inline-flex min-h-9 items-center gap-1.5 rounded-og-md px-2 text-og-xs pointer-coarse:min-h-11",
                          active === signal.id
                            ? "bg-og-surface-3 text-og-fg"
                            : "text-og-fg-muted hover:text-og-fg",
                        )}
                      >
                        {signal.icon}
                        {signal.id === "incoming"
                          ? t("sessionChrome.lengthIncoming", { length: incoming.length })
                          : signal.label}
                      </button>
                    ))}
                </div>
              </motion.div>
            ) : null}
          </AnimatePresence>
          {goal?.mutationError ? (
            <p role="alert" className="px-3 pb-2 text-og-xs text-og-danger">
              {t("sessionChrome.goalActionNotConfirmedError", {
                error: formatError(goal.mutationError),
              })}
            </p>
          ) : null}
          <div
            id={panelId}
            data-og-session-chrome-panel-shell=""
            aria-hidden={!open}
            {...inertProps(!open)}
            className="grid overflow-hidden motion-reduce:transition-none"
            style={{
              gridTemplateRows: open ? "1fr" : "0fr",
              opacity: open ? 1 : 0,
              pointerEvents: open ? "auto" : "none",
              transitionProperty: "grid-template-rows, opacity",
              transitionDuration: "var(--og-session-chrome-duration)",
              transitionTimingFunction: "var(--_og-session-chrome-ease)",
            }}
          >
            <div className="min-h-0 overflow-hidden">
              <div
                className={cn(
                  "relative overflow-y-auto overscroll-contain",
                  activityOpen
                    ? "rounded-b-og-lg bg-og-surface-2/50"
                    : "mt-1 rounded-og-lg bg-og-surface-2/50",
                )}
                style={{
                  maxHeight: "var(--og-session-chrome-panel-max-height)",
                  paddingInline: "var(--og-session-chrome-panel-pad-x)",
                  paddingBlock: "var(--og-session-chrome-panel-pad-y)",
                }}
              >
                <AnimatePresence initial={false}>
                  {active && active !== "commands" && panelBody ? (
                    <motion.div
                      key={active}
                      data-og-session-chrome-panel-frame={active}
                      initial={reduceMotion ? false : { opacity: 0 }}
                      animate={{ opacity: 1, position: "relative" }}
                      exit={
                        reduceMotion
                          ? { opacity: 1, position: "relative" }
                          : {
                              opacity: 0,
                              position: "absolute",
                              top: 0,
                              left: 0,
                              right: 0,
                            }
                      }
                      transition={{ duration: crossfadeDuration, ease }}
                    >
                      {panelBody}
                    </motion.div>
                  ) : null}
                </AnimatePresence>
                {active === "commands" ? (
                  <motion.div
                    key="commands"
                    initial={reduceMotion ? false : { opacity: 0 }}
                    animate={{ opacity: 1 }}
                    transition={{ duration: crossfadeDuration, ease }}
                  >
                    {panelBody}
                  </motion.div>
                ) : null}
              </div>
            </div>
          </div>
        </div>
      </div>
    </TooltipProvider>
  );
}
