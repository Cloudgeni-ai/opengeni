// Pin a built-in entry the full console keeps off its rail (Meetings, one of
// the Apps) to the sidebar, or unpin it, from outside the rail: the Meetings
// card on the Apps page. It is the same personal `navOrder` a drag in the rail
// saves (docs/sidebar-layout.md), so the rail and a drag afterwards agree.
import { useState } from "react";
import { toast } from "sonner";
import type { SidebarNavEntry } from "@opengeni/contracts/sidebar-layout";
import { userErrorText } from "@opengeni/react/ui/api-error";
import { useSidebarLayout } from "@/components/sidebar-layout/use-sidebar-layout";

type NavOptions = {
  navOrder?: readonly string[] | null | undefined;
  navSetup?: readonly string[] | null | undefined;
  hiddenNavEntries?: readonly string[] | null | undefined;
};

/** Whether `entry` shows at the top of the rail: placed there and not hidden. */
export function navEntryPinned(options: NavOptions | null | undefined, entry: string): boolean {
  return (
    (options?.navOrder ?? []).includes(entry) && !(options?.hiddenNavEntries ?? []).includes(entry)
  );
}

/**
 * The options change that pins `entry` to the rail (just after Apps, or last
 * when the person's order has no Apps) or takes it off again. Without an
 * order of their own it saves only that place, so each interface keeps its
 * own defaults (and the simplified one its Advanced group). The group in
 * effect (perhaps the workspace's) is saved with it, as a personal order
 * replaces both. A hidden entry shows again when pinned.
 */
export function navEntryPinChange(
  options: NavOptions | null | undefined,
  entry: SidebarNavEntry,
  pinned: boolean,
): {
  op: "options";
  navOrder: string[];
  navSetup?: string[];
  hiddenNavEntries?: SidebarNavEntry[];
} {
  const order = [...(options?.navOrder ?? ["apps"])].filter((key) => key !== entry);
  if (pinned) {
    const apps = order.indexOf("apps");
    order.splice(apps >= 0 ? apps + 1 : order.length, 0, entry);
  }
  const hidden = options?.hiddenNavEntries ?? [];
  return {
    op: "options",
    navOrder: order,
    ...(options?.navSetup ? { navSetup: [...options.navSetup] } : {}),
    ...(pinned && hidden.includes(entry)
      ? { hiddenNavEntries: hidden.filter((key) => key !== entry) as SidebarNavEntry[] }
      : {}),
  };
}

/**
 * Whether `entry` is in this person's sidebar, and a way to change that.
 * `available` is false where they have no sidebar of their own.
 */
export function useNavEntryPin(workspaceId: string, entry: SidebarNavEntry) {
  const { layout, options, update } = useSidebarLayout(workspaceId);
  // Shown at once while the change saves, as the rail's own moves are.
  const [saving, setSaving] = useState<boolean | null>(null);
  const pinned = saving ?? navEntryPinned(options, entry);
  return {
    available: layout?.personal.available === true,
    pinned,
    /** True while a change saves: one at a time, so the last choice is the one kept. */
    saving: saving !== null,
    setPinned: (next: boolean) => {
      if (saving !== null) return;
      setSaving(next);
      void update({ scope: "personal", changes: [navEntryPinChange(options, entry, next)] })
        .catch((error: unknown) =>
          toast.error("Couldn't change the sidebar", { description: userErrorText(error) }),
        )
        .finally(() => setSaving(null));
    },
  };
}
