import { scheduledLearningDestinationKey } from "@/lib/scheduled-tasks";
import { SCHEDULED_TASK_AGENT_CHAT_CHANGE_METADATA_KEY } from "@opengeni/contracts";
import { cn } from "@opengeni/react/app/lib/utils";
import type { ScheduledTask, Session } from "@opengeni/react/app/types";
import { isApiError, userErrorText } from "@opengeni/react/ui/api-error";
import { useField } from "@opengeni/react/ui/field";
import { SegmentedControl, type SegmentedControlProps } from "@opengeni/react/ui/segmented-control";
import type { ScheduleDraft } from "../schedule-model";

/* ----------------------------------------------------------------------------
   The agent schedule form.
   -------------------------------------------------------------------------- */

export const NOT_AGENT_CHAT = "Not a chat with this agent.";

/** The chat an automation left when its agent changed, as the server recorded it. */
export function agentChatChangeOf(
  task: ScheduledTask | null | undefined,
): { sessionId: string } | null {
  const value = task?.metadata[SCHEDULED_TASK_AGENT_CHAT_CHANGE_METADATA_KEY];
  if (!value || typeof value !== "object") return null;
  const sessionId = (value as { sessionId?: unknown }).sessionId;
  return typeof sessionId === "string" ? { sessionId } : null;
}

export function scheduledLearningScope(
  form: ScheduleDraft,
  sessions: Session[],
): "personal" | "workspace" {
  if (
    form.agentLearningBaselineScope &&
    form.agentLearningDestinationKey === scheduledLearningDestinationKey(form)
  )
    return form.agentLearningBaselineScope;
  const target =
    form.runMode === "existing_session"
      ? sessions.find((session) => session.id === form.targetSessionId)
      : null;
  return target?.tenancy?.visibility === "private" || target?.memoryScope === "user"
    ? "personal"
    : "workspace";
}

/** A segmented control named by the enclosing Field's label. */
export function FieldSegmented<Value extends string>(
  props: Omit<SegmentedControlProps<Value>, "aria-labelledby">,
) {
  const field = useField();
  return (
    <SegmentedControl<Value>
      {...props}
      className={cn("self-start", props.className)}
      aria-labelledby={field?.labelId}
      aria-describedby={field?.describedBy}
    />
  );
}

export type EachRun = "new_session_per_run" | "reusable_session" | "existing_session";

export type IfStillRunning = "steer" | "interrupt" | "queue" | "skip";

export const IF_STILL_RUNNING_HINT: Record<IfStillRunning, string> = {
  steer:
    "The new run reaches the agent at its next step, so it handles both together. Anything else working in the chat, like your own message, still finishes first.",
  interrupt:
    "The new run reaches the agent at its next step, even when you or someone else started what it is doing. The agent keeps its work so far. An approval or question waiting in the chat is closed.",
  queue: "The new run waits, then starts when the previous one finishes.",
  skip: "The new run is skipped. The next one runs as normal.",
};

export const IF_STILL_RUNNING_SUMMARY: Record<IfStillRunning, string> = {
  steer: "Steer if still running",
  interrupt: "Interrupt if still running",
  queue: "Queue if still running",
  skip: "Skip if still running",
};

export interface FormErrors {
  prompt?: string;
  name?: string;
  target?: string;
  machine?: string;
  /** The schedule and the events disagree, such as run once on a repeating schedule. */
  when?: string;
  /** The event-runs-per-hour setting. */
  maxRunsPerHour?: string;
  /** The quiet period before an event run. */
  quietSeconds?: string;
}

/**
 * Server errors read as what happened and what to do inside the form, never
 * "Opengeni API 422: …". A short validation sentence from the server is kept.
 */
export async function withFriendlyError<T>(lead: string, request: Promise<T>): Promise<T> {
  try {
    return await request;
  } catch (error) {
    // FormPage separates API advice from its technical details. Keep the
    // structured error intact so request IDs never enter the main message.
    if (isApiError(error)) throw error;
    throw new Error(`${lead} ${userErrorText(error)}`, { cause: error });
  }
}
