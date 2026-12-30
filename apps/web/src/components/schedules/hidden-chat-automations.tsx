/**
 * Your own automations that continue a chat somebody else made Only me. You
 * see what you set yourself and when it last ran, and can pause or delete it.
 * Nothing about the chat or the runs, so the row doesn't open.
 */
import { useState } from "react";
import { CalendarClockIcon, PauseIcon, Trash2Icon } from "lucide-react";
import { toast } from "sonner";

import { DestructiveConfirm } from "@opengeni/react/app/components/ui/destructive-confirm";
import { useAppContext } from "@opengeni/react/app/app-context";
import type { HiddenChatScheduledTask } from "@opengeni/react/app/types";
import { DropdownMenuItem, DropdownMenuSeparator } from "@opengeni/react/ui/dropdown-menu";
import { ListRow } from "@opengeni/react/ui/list-row";
import { LogoTile } from "@opengeni/react/ui/logo-tile";
import { RelativeTime } from "@opengeni/react/ui/relative-time";

import { scheduleErrorText, scheduleWords } from "./schedule-model";

type AppClient = ReturnType<typeof useAppContext>["client"];

/** Null when they couldn't be read, also from a server that doesn't know them. */
export async function loadHiddenChatAutomations(
  client: AppClient,
  workspaceId: string,
): Promise<HiddenChatScheduledTask[] | null> {
  try {
    const { schedules } = await client.listHiddenChatScheduledTasks(workspaceId);
    return Array.isArray(schedules) ? schedules : null;
  } catch {
    return null;
  }
}

export function HiddenChatAutomationRow({
  automation,
  now,
  narrow,
  onPause,
  onDelete,
}: {
  automation: HiddenChatScheduledTask;
  now: Date;
  /** The list shows no fact columns, so the last run moves under the reason. */
  narrow: boolean;
  /** Both absent for someone who can't manage automations. */
  onPause?: (() => void) | undefined;
  onDelete?: (() => void) | undefined;
}) {
  const { name, status, schedule, createdAt, lastRunAt } = automation;
  const created = <RelativeTime date={createdAt} format="date" prefix="Created" />;
  return (
    <ListRow
      leading={<LogoTile name={name} icon={<CalendarClockIcon />} />}
      title={name}
      disabled
      disabledReason={
        <>
          Its chat isn't available to you
          {narrow ? (
            <span className="block text-fg-subtle">
              {lastRunAt ? <RelativeTime date={lastRunAt} prefix="Last run" /> : "Never run"}
              {" · "}
              {created}
            </span>
          ) : null}
        </>
      }
      meta={[
        status === "paused" ? "Paused" : "Active",
        // "Only when you run it" would be wrong here: they can't.
        schedule.type === "manual" ? null : scheduleWords(schedule, now).short,
        narrow ? null : created,
      ]}
      cells={{
        last: lastRunAt ? (
          <RelativeTime date={lastRunAt} inSentence />
        ) : (
          <span className="text-fg-subtle">Never run</span>
        ),
      }}
      menu={
        onPause && onDelete ? (
          <>
            {status === "paused" ? null : (
              <>
                <DropdownMenuItem onSelect={onPause}>
                  <PauseIcon />
                  Pause
                </DropdownMenuItem>
                <DropdownMenuSeparator />
              </>
            )}
            <DropdownMenuItem variant="destructive" onSelect={onDelete}>
              <Trash2Icon />
              Delete
            </DropdownMenuItem>
          </>
        ) : undefined
      }
      menuLabel={`More actions for ${name}`}
    />
  );
}

export function useHiddenChatAutomationActions({
  workspaceId,
  update,
  onChanged,
}: {
  workspaceId: string;
  /** Changes the listed rows; a refresh already under way must not undo it. */
  update: (change: (rows: HiddenChatScheduledTask[]) => HiddenChatScheduledTask[]) => void;
  onChanged: () => void;
}) {
  const { client } = useAppContext();
  const [confirmDelete, setConfirmDelete] = useState<HiddenChatScheduledTask | null>(null);

  const setStatus = (id: string, status: HiddenChatScheduledTask["status"]) =>
    update((rows) => rows.map((row) => (row.id === id ? { ...row, status } : row)));

  const pause = async (automation: HiddenChatScheduledTask) => {
    setStatus(automation.id, "paused");
    try {
      await client.pauseHiddenChatScheduledTask(workspaceId, automation.id);
      setStatus(automation.id, "paused");
      toast.success(`Paused ${automation.name}`);
    } catch (error) {
      setStatus(automation.id, automation.status);
      toast.error("Couldn't pause the automation", { description: scheduleErrorText(error) });
    }
    onChanged();
  };

  const dialog = (
    <DestructiveConfirm
      open={confirmDelete !== null}
      onOpenChange={(open) => {
        if (!open) setConfirmDelete(null);
      }}
      title={confirmDelete ? `Delete ${confirmDelete.name}?` : "Delete automation?"}
      consequences={["It won't run again.", "This can't be undone."]}
      confirmLabel="Delete automation"
      pendingLabel="Deleting…"
      onConfirm={async () => {
        const automation = confirmDelete;
        if (!automation) return false;
        try {
          await client.deleteHiddenChatScheduledTask(workspaceId, automation.id);
        } catch (error) {
          toast.error("Couldn't delete the automation", { description: scheduleErrorText(error) });
          onChanged();
          return false;
        }
        toast(`Deleted ${automation.name}`);
        update((rows) => rows.filter((row) => row.id !== automation.id));
        onChanged();
        return true;
      }}
    />
  );

  return { pause, requestDelete: setConfirmDelete, dialog };
}
