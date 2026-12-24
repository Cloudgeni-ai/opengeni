import {
  resolveWorkspaceSessionArchiveIdleDays,
  workspaceOwnSessionArchiveIdleDays,
} from "@opengeni/contracts";
import { useAppContext } from "@opengeni/react/app/app-context";
import { Button } from "@opengeni/react/ui/button";
import { SelectMenu } from "@opengeni/react/ui/select-menu";
import { SettingRow } from "@opengeni/react/ui/setting-row";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";

const CHOICES = [1, 3, 7, 14, 30, 60, 90, 180, 365, 730];
const STANDARD = "standard";

const daysText = (days: number) => `${days} ${days === 1 ? "day" : "days"}`;

/** The times offered: the round ones up to the maximum, the maximum, and the one in use. */
export function autoArchiveChoices(input: {
  standardDays: number;
  maxDays: number;
  currentDays: number;
}): number[] {
  const days = new Set([
    ...CHOICES.filter((choice) => choice <= input.maxDays),
    input.maxDays,
    input.currentDays,
  ]);
  // The standard is its own choice, which also follows it when it changes.
  days.delete(input.standardDays);
  return [...days].sort((left, right) => left - right);
}

/** What saving a shorter time does, in one line. `null`: the count failed. */
export function shorterTimeText(count: { chats: number; more: boolean } | null): string {
  if (!count) return "Chats idle longer than this will be archived soon. You can restore them.";
  const one = count.chats === 1 && !count.more;
  const chats = count.more
    ? `More than ${count.chats} chats`
    : one
      ? "1 chat"
      : `${count.chats} chats`;
  return `${chats} will be archived soon. You can restore ${one ? "it" : "them"}.`;
}

/**
 * How long this workspace's chats may be idle before they are archived. Shown
 * where the server archives idle chats and lets a workspace choose. A longer
 * time saves at once; a shorter one that would archive chats says so first.
 */
export function AutoArchiveRow({
  workspaceId,
  canManage,
}: {
  workspaceId: string;
  canManage: boolean;
}) {
  const context = useAppContext();
  const { client, clientConfig } = context;
  const settings = context.workspaces.find((item) => item.id === workspaceId)?.settings;
  const [saving, setSaving] = useState(false);
  /** A shorter time not saved yet; `count` is undefined while it is counted. */
  const [shorter, setShorter] = useState<{
    days: number | null;
    count?: { chats: number; more: boolean } | null;
  } | null>(null);
  // The newest choice: a count that answers later belongs to an older one.
  const latest = useRef(0);
  const drop = () => {
    latest.current += 1;
    setShorter(null);
  };
  // Leaving the workspace drops an unsaved choice.
  useEffect(drop, [workspaceId]);
  const deployment = clientConfig.sessionArchive;
  if (!deployment?.maxIdleDays) return null;

  const standardDays = deployment.idleDays;
  const maxDays = deployment.maxIdleDays;
  const currentDays = resolveWorkspaceSessionArchiveIdleDays(settings, deployment);
  const own = workspaceOwnSessionArchiveIdleDays(settings);
  // An own time equal to the standard stays as chosen: it doesn't follow it.
  const saved = own === null ? null : currentDays;
  const chosen = shorter ? shorter.days : saved;

  async function save(days: number | null) {
    const accepted = context.captureWorkspaceInvocation(workspaceId);
    if (!accepted) return;
    setSaving(true);
    try {
      // Says what went wrong itself, and then returns null.
      const updated = await context.updateWorkspaceSettings(workspaceId, {
        sessionArchiveIdleDays: days,
      });
      if (!context.ownsWorkspaceInvocation(workspaceId, accepted)) return;
      if (updated) {
        setShorter(null);
        toast.success(`Chats are archived after ${daysText(days ?? standardDays)} idle`);
      } else {
        // Not saved: a choice that was asked about stays, to try Save again.
        setShorter((current) => (current?.count === undefined ? null : current));
      }
    } finally {
      setSaving(false);
    }
  }

  async function choose(days: number | null) {
    drop();
    const choice = latest.current;
    if (days === saved) return;
    const next = days ?? standardDays;
    if (next >= currentDays) return await save(days);
    setShorter({ days });
    const count = await client.previewSessionArchive(workspaceId, next).catch(() => null);
    if (latest.current !== choice) return;
    if (count?.chats === 0) return await save(days);
    setShorter({ days, count });
  }

  return (
    <SettingRow
      label="Archive idle chats after"
      description={`Archived chats stay readable and can be restored. The longest is ${daysText(maxDays)}. To keep one chat, turn on “Never archive automatically” in its menu.`}
      controlWidth="select"
      control={
        <SelectMenu
          size="sm"
          showMetaInTrigger
          value={chosen === null ? STANDARD : String(chosen)}
          onValueChange={(value) => void choose(value === STANDARD ? null : Number(value))}
          disabled={!canManage || saving}
          disabledReason={canManage ? undefined : "Only workspace admins can change this."}
          options={[
            { days: standardDays, value: STANDARD, meta: "Standard" },
            ...autoArchiveChoices({ standardDays, maxDays, currentDays: saved ?? maxDays }).map(
              (days) => ({
                days,
                value: String(days),
                meta: days === maxDays ? "Longest" : undefined,
              }),
            ),
            ...(saved === standardDays
              ? [{ days: standardDays, value: String(standardDays), meta: undefined }]
              : []),
          ]
            .sort((left, right) => left.days - right.days)
            .map(({ days, value, meta }) => ({ value, label: daysText(days), meta }))}
        />
      }
      hint={
        shorter && shorter.count === undefined ? (
          <span role="status">Not saved yet. Counting the chats this archives…</span>
        ) : shorter?.count !== undefined ? (
          <span className="flex flex-wrap items-center gap-2" data-auto-archive-shorter="">
            <span role="status">{shorterTimeText(shorter.count)}</span>
            <span className="flex gap-2">
              <Button
                type="button"
                size="sm"
                disabled={saving}
                onClick={() => void save(shorter.days)}
                className="pointer-coarse:h-11"
              >
                Save
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={saving}
                onClick={drop}
                className="pointer-coarse:h-11"
              >
                Cancel
              </Button>
            </span>
          </span>
        ) : undefined
      }
    />
  );
}
