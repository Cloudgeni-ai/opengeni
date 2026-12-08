import type {
  ChatLineageNode as LineageNode,
  SessionGoal,
  ChatSession as SessionSummary,
} from "@opengeni/sdk";
import { type OpenGeniText } from "./messages/runtime";
import { sessionAdmissionBlocked } from "./session-status-model";
import { useEffect, useState } from "react";

/* Renderer-neutral session chrome signals shared by the web dock and native
   apps: the sub-agents chip and the goal chip. */

/**
 * Which parts of how the agent works a conversation shows. Every switch
 * defaults to `true`; set one to `false` to hide only that part. As an
 * `agentSignals` value, `true` shows all of them and `false` hides all of them.
 */
export type AgentSignalOptions = {
  /** The goal pill above the composer (for example "Goal · Paused · agent"). */
  goal?: boolean | undefined;
  /** The helper agents segment above the composer. */
  agents?: boolean | undefined;
  /** The running commands segment above the composer. */
  commands?: boolean | undefined;
  /**
   * Detail on each turn row: the live step under it and its step facets
   * (a host's `turnSummary` facets included), and an automation run's work.
   * Off, a row reads only its status ("Working · 8s", "Worked for 8s") and an
   * automation run shows as its one line and its answer.
   */
  turnDetail?: boolean | undefined;
};

/** `agentSignals`: `true` (the default) shows everything, `false` hides everything. */
export type AgentSignals = boolean | AgentSignalOptions;

export type ResolvedAgentSignals = {
  goal: boolean;
  agents: boolean;
  commands: boolean;
  turnDetail: boolean;
};

/** Each switch of an `agentSignals` value, with omitted ones shown. */
export function resolveAgentSignals(signals: AgentSignals | undefined): ResolvedAgentSignals {
  if (typeof signals === "boolean") {
    return { goal: signals, agents: signals, commands: signals, turnDetail: signals };
  }
  return {
    goal: signals?.goal !== false,
    agents: signals?.agents !== false,
    commands: signals?.commands !== false,
    turnDetail: signals?.turnDetail !== false,
  };
}

export type SessionAgentsSignal = {
  count: number;
  detail: string;
  tone: "running" | "waiting" | "neutral";
};

/** The agents chip for a session's spawned workers, or undefined without any. */
export function sessionAgentsSignal(
  t: OpenGeniText,
  agents: readonly Pick<LineageNode, "session">[],
): SessionAgentsSignal | undefined {
  if (agents.length === 0) return undefined;
  const running = agents.filter(
    (node) => node.session.status === "running" && node.session.effectiveControl.state === "active",
  ).length;
  const paused = agents.filter((node) => node.session.effectiveControl.state === "paused").length;
  return {
    count: agents.length,
    detail:
      running > 0
        ? t("sessionAgentsModel.runningCount", { count: running })
        : paused > 0
          ? t("sessionAgentsModel.pausedCount", { count: paused })
          : t("sessionAgentsModel.idle"),
    tone: running > 0 ? "running" : paused > 0 ? "waiting" : "neutral",
  };
}

/** One human word for a goal's state, as the web goal pill reads. */
export function sessionGoalStateLabel(t: OpenGeniText, goal: Pick<SessionGoal, "status">): string {
  if (goal.status === "completed") return t("sessionAgentsModel.completed");
  if (goal.status === "paused") return t("sessionAgentsModel.paused");
  return t("sessionAgentsModel.active");
}

/**
 * Compact "waiting for" duration since `iso`, e.g. "<1m", "5m", "10h", "3d".
 * Unlike the rail's relative-time label it never collapses to "now" or a
 * calendar date: a session can wait for input for weeks and the wait should
 * keep reading as a duration. Empty for an unparseable timestamp.
 */
export function formatWaitingSince(iso: string, now: Date = new Date()): string {
  const since = Date.parse(iso);
  if (Number.isNaN(since)) return "";
  const seconds = Math.max(0, Math.floor((now.getTime() - since) / 1000));
  if (seconds < 60) return "<1m";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

/** A sub-agent row's loud trailing word, and the status tone it reads in. */
export type SessionAgentAttention = {
  word: string;
  /** How long it has waited on you ("10h"), or empty. */
  waitingFor: string;
  tone: "failed" | "waiting";
  title?: string | undefined;
};

/**
 * The word a manager must act on in a sub-agent list, shared by the web panel
 * and the phone sheet: a failed agent, one the runtime could not start, one
 * waiting on you (and for how long, from the server's `requiresActionSince`),
 * or a paused one. Null for calm rows, which show their last update instead.
 */
export function sessionAgentAttention(
  t: OpenGeniText,
  session: Pick<SessionSummary, "status" | "requiresActionSince" | "admissionBlock">,
  paused: boolean,
  now: Date = new Date(),
): SessionAgentAttention | null {
  if (session.status === "failed") {
    return { word: t("sessionAgentsModel.failed"), waitingFor: "", tone: "failed" };
  }
  // The runtime could not start its next step: loud, but not a request of you.
  if (sessionAdmissionBlocked(session)) {
    return {
      word: t("sessionAgentsModel.stuck"),
      waitingFor: "",
      tone: "failed",
      title: t("sessionAgentsModel.couldNotStartItsNextStep"),
    };
  }
  if (session.status === "requires_action") {
    const since = session.requiresActionSince ?? null;
    const waitingFor = since ? formatWaitingSince(since, now) : "";
    return {
      word: waitingFor
        ? t("sessionAgentsModel.needsYouFor", { duration: waitingFor })
        : t("sessionAgentsModel.needsYou"),
      waitingFor,
      tone: "waiting",
      ...(since
        ? {
            title: t("sessionAgentsModel.waitingForYourInputSince", {
              time: new Date(since).toLocaleString(),
            }),
          }
        : {}),
    };
  }
  if (paused) return { word: t("sessionAgentsModel.paused"), waitingFor: "", tone: "waiting" };
  return null;
}

/* The agent's deliberate wait: shared by the web conversation line and the native apps. */

/** The agent's deliberate wait: its own reason and the deadline of its next check. */
export type SessionChromeWait = {
  reason: string;
  deadlineAt: string;
};

export type SessionChromeWaitPresentation = {
  /** The agent's own short reason, or a neutral fallback for verbose notes. */
  headline: string;
  /** Next check as a clock time ("3:04 PM", with the date when not today). */
  clock: string;
  /** The deadline has passed; the wait resumes on the next check. */
  due: boolean;
  /** One sentence for the panel and the chip's hover text. */
  detail: string;
  /** Reason and detail as one sentence: the chip's accessible name and announcement. */
  label: string;
  /** Older agents put long internal notes here; shown only in the panel. */
  verboseReason: string | null;
};

/** Copy for the wait signal. Pure so the line, panel and tests agree. */
export function sessionChromeWaitPresentation(
  t: OpenGeniText,
  wait: SessionChromeWait,
  now: number,
): SessionChromeWaitPresentation {
  const deadline = new Date(wait.deadlineAt);
  const valid = !Number.isNaN(deadline.getTime());
  const clock = valid
    ? deadline.toLocaleString(t.locale, {
        ...(deadline.toDateString() === new Date(now).toDateString()
          ? {}
          : { month: "short", day: "numeric" }),
        hour: "numeric",
        minute: "2-digit",
      })
    : "";
  const due = !valid || deadline.getTime() <= now;
  const reason = wait.reason.trim();
  // Older agents used this field for verbose internal notes. Keep those out of
  // the one-line status and show them only in the panel.
  const compact = reason.length <= 180 && !/[\n]|[0-9a-f]{8}-[0-9a-f-]{27,}/i.test(reason);
  const headline = compact && reason ? reason : t("sessionChrome.waitFallback");
  const detail = due
    ? t("sessionChrome.waitRecheckDue")
    : t("sessionChrome.waitChecksAgain", { clockTime: clock });
  return {
    headline,
    clock,
    due,
    detail,
    label: t("sessionChrome.waitLabel", { reason: headline.replace(/[.\s]+$/, ""), detail }),
    verboseReason: compact ? null : reason || null,
  };
}

/** Re-renders only when the wait's copy can change: at its deadline and at midnight. */
export function useSessionWaitClock(deadlineAt: string | undefined): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (deadlineAt) setNow(Date.now());
  }, [deadlineAt]);
  useEffect(() => {
    if (!deadlineAt) return;
    const current = Date.now();
    const midnight = new Date(current);
    midnight.setHours(24, 0, 0, 0);
    const deadline = Date.parse(deadlineAt);
    const next =
      Number.isFinite(deadline) && deadline > current
        ? Math.min(deadline, midnight.getTime())
        : midnight.getTime();
    const timer = setTimeout(() => setNow(Date.now()), Math.min(next - current + 50, 2 ** 31 - 1));
    return () => clearTimeout(timer);
  }, [deadlineAt, now]);
  return now;
}
