// Pin a built-in entry the full console keeps off its rail (Meetings, one of
// the Apps) to the sidebar, or unpin it, from outside the rail: the Meetings
// card on the Apps page. It is the same personal `navOrder` a drag in the rail
// saves (docs/sidebar-layout.md), so the rail and a drag afterwards agree.
import { useSyncExternalStore } from "react";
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
 * The options change that pins `entry` to the rail (just after Apps; where
 * the order leaves Apps out, the rail shows it there anyway, see
 * `arrangeNav`) or takes it off again. Once the order names it, it keeps
 * that place: off hides it and on shows it again, so nothing placed after
 * it moves. Without an order of their own it saves only that
 * place, so each interface keeps its own defaults (and the simplified one
 * its Advanced group); no other entry is ever written into the order. The
 * group in effect (perhaps the workspace's) is saved with it, as a personal
 * order replaces both. A hidden entry shows again when pinned.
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
  const order = [...(options?.navOrder ?? ["apps"])];
  if (pinned && !order.includes(entry)) {
    const apps = order.indexOf("apps");
    order.splice(apps >= 0 ? apps + 1 : order.length, 0, entry);
  }
  const hidden = (options?.hiddenNavEntries ?? []) as readonly SidebarNavEntry[];
  // Off, an entry the order names stays in it, hidden: what was placed
  // after it keeps its place, and turning it on again puts it back there.
  const nextHidden =
    pinned && hidden.includes(entry)
      ? hidden.filter((key) => key !== entry)
      : !pinned && order.includes(entry) && !hidden.includes(entry)
        ? [...hidden, entry]
        : hidden;
  return {
    op: "options",
    navOrder: order,
    ...(options?.navSetup ? { navSetup: [...options.navSetup] } : {}),
    ...(nextHidden !== hidden ? { hiddenNavEntries: [...nextHidden] } : {}),
  };
}

/**
 * The changes saving, by workspace and entry. They live outside the card, so
 * a card that leaves the page and comes back (a search hides it, then
 * shows it) still waits for its save before taking another.
 */
const savingPins = new Map<string, boolean>();
const savingPinListeners = new Set<() => void>();

function setSavingPin(key: string, value: boolean | null) {
  if (value === null) savingPins.delete(key);
  else savingPins.set(key, value);
  for (const listener of savingPinListeners) listener();
}

function subscribeSavingPins(listener: () => void) {
  savingPinListeners.add(listener);
  return () => {
    savingPinListeners.delete(listener);
  };
}

/**
 * Whether `entry` is in this person's sidebar, and a way to change that.
 * `available` is false where they have no sidebar of their own.
 */
export function useNavEntryPin(workspaceId: string, entry: SidebarNavEntry) {
  const { layout, options, updateFrom } = useSidebarLayout(workspaceId);
  // Shown at once while the change saves, as the rail's own moves are.
  const key = `${workspaceId}\u0000${entry}`;
  const saving = useSyncExternalStore(
    subscribeSavingPins,
    () => savingPins.get(key) ?? null,
    () => null,
  );
  const pinned = saving ?? navEntryPinned(options, entry);
  return {
    available: layout?.personal.available === true,
    pinned,
    /** True while a change saves: one at a time, so the last choice is the one kept. */
    saving: saving !== null,
    setPinned: (next: boolean) => {
      if (savingPins.has(key)) return;
      setSavingPin(key, next);
      // In the same queue as the rail's moves, and built from the options in
      // effect when its turn comes, so neither undoes the other.
      void updateFrom((latest) => ({
        scope: "personal",
        changes: [navEntryPinChange(latest, entry, next)],
      }))
        .catch((error: unknown) =>
          toast.error("Couldn't change the sidebar", { description: userErrorText(error) }),
        )
        .finally(() => setSavingPin(key, null));
    },
  };
}
