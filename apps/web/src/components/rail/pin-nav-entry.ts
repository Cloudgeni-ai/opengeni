// Pin a built-in entry the full console keeps off its rail (Meetings, one of
// the Apps) to the sidebar, or unpin it, from outside the rail: the Meetings
// card on the Apps page. It is the same personal `navOrder` a drag in the rail
// saves (docs/sidebar-layout.md), so the rail and a drag afterwards agree.
import { useSyncExternalStore } from "react";
import { toast } from "sonner";
import { sidebarNavItemId, type SidebarNavEntry } from "@opengeni/contracts/sidebar-layout";
import { userErrorText } from "@opengeni/react/ui/api-error";
import { useSidebarLayout } from "@/components/sidebar-layout/use-sidebar-layout";
import { navEntryKey } from "./hidden-nav-entries";
import { arrangeNav, navArrangementToSave, placeSidebarItems, storedNavOrder } from "./nav-order";
import { navItemKey, primaryWorkspaceItems } from "./workspace-nav-data";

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
 * The full console's rail, top to bottom, as a saved order shows it (the
 * sidebar's own items it names among the entries): what Meetings is pinned
 * into, where Apps already has its place even when the order leaves it out.
 */
function fullConsoleTop(order: readonly string[]): string[] {
  const defaults = {
    top: [
      "new_session",
      "inbox",
      ...primaryWorkspaceItems(false).map((item) => navEntryKey(navItemKey(item))),
    ],
    group: [],
  };
  const items = order.filter((key) => sidebarNavItemId(key) !== null);
  const top = placeSidebarItems(arrangeNav(defaults, order, []).top, order, items);
  // Keys it doesn't show (another interface's entries) keep their saved places.
  return storedNavOrder(navArrangementToSave({ top, group: [] }, order, null, false).top);
}

/**
 * The options change that pins `entry` to the rail (just after Apps) or
 * takes it off again. Without an order of their own it saves only that
 * place, so each interface keeps its own defaults (and the simplified one
 * its Advanced group); an order that leaves Apps out is saved as the rail
 * shows it, so nothing else moves. The group in effect (perhaps the
 * workspace's) is saved with it, as a personal order replaces both. A
 * hidden entry shows again when pinned.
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
  const saved = options?.navOrder ?? null;
  let order = [...(saved ?? ["apps"])].filter((key) => key !== entry);
  if (pinned) {
    if (!order.includes("apps")) order = fullConsoleTop(order);
    order.splice(order.indexOf("apps") + 1, 0, entry);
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
