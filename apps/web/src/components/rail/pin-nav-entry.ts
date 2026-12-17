// Put a built-in entry the full console folds under More (Meetings) in the
// sidebar itself, or back under More, from outside the rail: the Meetings card
// on the Apps page. It is the same personal `navOrder` / `navSetup` a drag in
// the rail saves (docs/sidebar-layout.md), so the rail, Customize and a drag
// afterwards all agree.
import { useState } from "react";
import { toast } from "sonner";
import type { SidebarNavEntry } from "@opengeni/contracts/sidebar-layout";
import { userErrorText } from "@opengeni/react/ui/api-error";
import { useSidebarLayout } from "@/components/sidebar-layout/use-sidebar-layout";
import { navEntryKey } from "./hidden-nav-entries";
import { NAV_GROUP_KEY } from "./nav-order";
import { navItemKey, primaryWorkspaceItems } from "./workspace-nav-data";

/** The full console's own top order, before a person changes it. */
export function defaultFullNavOrder(): string[] {
  return [
    "new_session",
    "inbox",
    ...primaryWorkspaceItems(false).map((item) => navEntryKey(navItemKey(item))),
    NAV_GROUP_KEY,
  ];
}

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
 * The options change that puts `entry` at the top of the rail (just before
 * More, so the order the person has keeps its shape) or back under More. A
 * hidden entry shows again when put in the sidebar.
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
  const order = [...(options?.navOrder ?? defaultFullNavOrder())].filter((key) => key !== entry);
  const setup = options?.navSetup ? options.navSetup.filter((key) => key !== entry) : null;
  if (pinned) {
    const group = order.indexOf(NAV_GROUP_KEY);
    order.splice(group >= 0 ? group : order.length, 0, entry);
  } else if (setup) {
    setup.push(entry);
  }
  const hidden = options?.hiddenNavEntries ?? [];
  return {
    op: "options",
    navOrder: order,
    ...(setup ? { navSetup: setup } : {}),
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
    setPinned: (next: boolean) => {
      setSaving(next);
      void update({ scope: "personal", changes: [navEntryPinChange(options, entry, next)] })
        .catch((error: unknown) =>
          toast.error("Couldn't change the sidebar", { description: userErrorText(error) }),
        )
        .finally(() => setSaving(null));
    },
  };
}
