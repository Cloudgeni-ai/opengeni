/**
 * The row and page actions an automation shares between the list and its own
 * page: Run now, Pause (with Undo), Resume, the list switch's quiet pause and
 * resume, Delete, and Run or Dismiss for the events that came back to it.
 * Delete and Dismiss ask first in a centered confirm.
 * Every action goes through the same API calls the old page used; failures
 * say what happened in a toast and leave the list as it was.
 */
import { useCallback, useState, type ReactNode } from "react";
import { PauseIcon } from "lucide-react";
import { toast } from "sonner";

import {
  DestructiveConfirm,
  showUndoToast,
} from "@opengeni/react/app/components/ui/destructive-confirm";
import { useAppContext } from "@opengeni/react/app/app-context";
import type { ScheduledTask } from "@opengeni/react/app/types";

import {
  hasEventTriggers,
  isFinishedOnce,
  nextRunOf,
  runTimeLabel,
  scheduleErrorText,
} from "./schedule-model";
import { eventCountLabel } from "./schedule-held-events-notice";

export type ScheduleAction =
  | "pause"
  | "resume"
  | "trigger"
  | "delete"
  | "run-events"
  | "dismiss-events";

const ACTION_ERROR: Record<ScheduleAction, string> = {
  pause: "Couldn't pause the automation",
  resume: "Couldn't resume the automation",
  trigger: "Couldn't start a run",
  delete: "Couldn't delete the automation",
  "run-events": "Couldn't run the events",
  "dismiss-events": "Couldn't dismiss the events",
};

function heldEventCount(task: ScheduledTask | null): number {
  const held = task?.events?.held;
  return held ? held.retrying + held.waiting : 0;
}

export interface ScheduleActions {
  busyTaskId: string | null;
  /**
   * Pause or resume without a toast on success, for a switch that already
   * shows the new state. Says what failed in a toast and resolves to null.
   */
  setPaused: (task: ScheduledTask, paused: boolean) => Promise<ScheduledTask | null>;
  runNow: (task: ScheduledTask) => Promise<boolean>;
  pause: (task: ScheduledTask) => Promise<boolean>;
  resume: (task: ScheduledTask) => Promise<boolean>;
  requestDelete: (task: ScheduledTask) => void;
  /** Start the events that came back to the automation. */
  runHeldEvents: (task: ScheduledTask) => Promise<boolean>;
  /** Asks first: dismissed events can't be brought back. */
  requestDismissHeldEvents: (task: ScheduledTask) => void;
  /** The delete and dismiss confirms; render them once on the page. */
  dialogs: ReactNode;
}

export function useScheduleActions({
  workspaceId,
  onChanged,
  onDeleted,
}: {
  workspaceId: string;
  /** Called after a successful change, to reload what the page shows. */
  onChanged: (task: ScheduledTask) => void | Promise<void>;
  onDeleted?: (task: ScheduledTask) => void;
}): ScheduleActions {
  const { client } = useAppContext();
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<ScheduledTask | null>(null);
  const [confirmDismiss, setConfirmDismiss] = useState<ScheduledTask | null>(null);

  const run = useCallback(
    async (task: ScheduledTask, action: ScheduleAction): Promise<boolean> => {
      setBusyTaskId(task.id);
      try {
        if (action === "pause") {
          await client.pauseScheduledTask(workspaceId, task.id);
        } else if (action === "resume") {
          await client.resumeScheduledTask(workspaceId, task.id);
        } else if (action === "trigger") {
          await client.triggerScheduledTask(workspaceId, task.id);
        } else if (action === "run-events") {
          await client.runScheduledTaskHeldEvents(workspaceId, task.id);
        } else if (action === "dismiss-events") {
          await client.dismissScheduledTaskHeldEvents(workspaceId, task.id);
        } else {
          await client.deleteScheduledTask(workspaceId, task.id);
        }
        return true;
      } catch (error) {
        toast.error(ACTION_ERROR[action], { description: scheduleErrorText(error) });
        return false;
      } finally {
        setBusyTaskId(null);
      }
    },
    [client, workspaceId],
  );

  // Leaves busyTaskId alone: each switch shows its own pending state, so
  // several rows can change at once.
  const setPaused = useCallback(
    async (task: ScheduledTask, paused: boolean): Promise<ScheduledTask | null> => {
      try {
        return paused
          ? await client.pauseScheduledTask(workspaceId, task.id)
          : await client.resumeScheduledTask(workspaceId, task.id);
      } catch (error) {
        toast.error(ACTION_ERROR[paused ? "pause" : "resume"], {
          description: scheduleErrorText(error),
        });
        return null;
      }
    },
    [client, workspaceId],
  );

  const resume = useCallback(
    async (task: ScheduledTask) => {
      const done = await run(task, "resume");
      if (!done) return false;
      const now = new Date();
      const next = nextRunOf({ ...task, status: "active" }, now);
      // A finished run-once automation is on again: it waits for its next event.
      const listening = hasEventTriggers(task);
      toast.success(`${isFinishedOnce(task) ? "Turned on" : "Resumed"} ${task.name}`, {
        description: next
          ? `Next run ${runTimeLabel(next, now)}.`
          : listening
            ? "It runs when a matching event arrives."
            : undefined,
      });
      await onChanged(task);
      return true;
    },
    [onChanged, run],
  );

  const pause = useCallback(
    async (task: ScheduledTask) => {
      const done = await run(task, "pause");
      if (!done) return false;
      showUndoToast({
        title: `Paused ${task.name}`,
        description: "It won't run until you resume it.",
        icon: <PauseIcon />,
        onUndo: () => void resume(task),
      });
      await onChanged(task);
      return true;
    },
    [onChanged, resume, run],
  );

  const runNow = useCallback(
    async (task: ScheduledTask) => {
      const done = await run(task, "trigger");
      if (!done) return false;
      toast.success(`Started ${task.name}`, {
        description: "Its chat shows up in your chats in a moment.",
      });
      await onChanged(task);
      return true;
    },
    [onChanged, run],
  );

  const runHeldEvents = useCallback(
    async (task: ScheduledTask) => {
      const done = await run(task, "run-events");
      if (!done) return false;
      toast.success(`Running ${eventCountLabel(heldEventCount(task))}`, {
        description: "The run shows up here in a moment.",
      });
      await onChanged(task);
      return true;
    },
    [onChanged, run],
  );

  const now = new Date();
  const next = confirmDelete ? nextRunOf(confirmDelete, now) : null;
  const dismissCount = heldEventCount(confirmDismiss);

  const dialogs = (
    <>
      <DestructiveConfirm
        open={confirmDelete !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmDelete(null);
        }}
        title={confirmDelete ? `Delete ${confirmDelete.name}?` : "Delete automation?"}
        consequences={[
          next
            ? `It stops running. The next run was ${runTimeLabel(next, now)}.`
            : confirmDelete && hasEventTriggers(confirmDelete) && !isFinishedOnce(confirmDelete)
              ? "It stops listening for events and won't run again."
              : "It won't run again.",
          "Chats from earlier runs stay in your chats.",
          "This can't be undone. Pause it instead to keep it for later.",
        ]}
        confirmLabel="Delete automation"
        pendingLabel="Deleting…"
        onConfirm={async () => {
          const task = confirmDelete;
          if (!task) return false;
          const done = await run(task, "delete");
          if (!done) return false;
          toast(`Deleted ${task.name}`);
          onDeleted?.(task);
          await onChanged(task);
          return true;
        }}
      />
      <DestructiveConfirm
        open={confirmDismiss !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmDismiss(null);
        }}
        title={`Dismiss ${eventCountLabel(dismissCount)}?`}
        consequences={[
          `No run starts for ${dismissCount === 1 ? "it" : "them"}.`,
          ...(confirmDismiss?.status === "active"
            ? ["New events still start the automation."]
            : []),
          "This can't be undone.",
        ]}
        confirmLabel="Dismiss"
        pendingLabel="Dismissing…"
        onConfirm={async () => {
          const task = confirmDismiss;
          if (!task) return false;
          const done = await run(task, "dismiss-events");
          if (!done) return false;
          toast(`Dismissed ${eventCountLabel(heldEventCount(task))}`);
          await onChanged(task);
          return true;
        }}
      />
    </>
  );

  return {
    busyTaskId,
    setPaused,
    runNow,
    pause,
    resume,
    requestDelete: setConfirmDelete,
    runHeldEvents,
    requestDismissHeldEvents: setConfirmDismiss,
    dialogs,
  };
}
