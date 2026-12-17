// Built-in rail entries a person (or the workspace default) hides
// (docs/sidebar-layout.md, `hiddenNavEntries`). The page you are on, and an
// entry with something waiting for you, still shows. "Remove from sidebar"
// on an entry hides it at once, while the change saves.
import { useRef, useSyncExternalStore } from "react";
import { toast } from "sonner";
import { SIDEBAR_NAV_ENTRIES, type SidebarNavEntry } from "@opengeni/contracts/sidebar-layout";
import { userErrorText } from "@opengeni/react/ui/api-error";
import { useSidebarLayout } from "@/components/sidebar-layout/use-sidebar-layout";
import { APPS_WORKSPACE_ITEM, navItemKey, type WorkspaceConfigTarget } from "./workspace-nav-data";

/** Each entry's rail key (`navItemKey`). */
const ENTRY_TARGETS: Readonly<Record<string, WorkspaceConfigTarget | string>> = {
  capabilities: "/workspaces/$workspaceId/plugins",
  knowledge: "/workspaces/$workspaceId/state",
  automations: "/workspaces/$workspaceId/automations",
  agents: "/workspaces/$workspaceId/agents",
  meetings: "/workspaces/$workspaceId/meetings",
  artifacts: "/workspaces/$workspaceId/artifacts",
  apps: navItemKey(APPS_WORKSPACE_ITEM),
  get_started: "/workspaces/$workspaceId/get-started",
};

/** A rail destination's entry id (`navItemKey` to `inbox`, `agents`, ...), for ordering. */
export function navEntryKey(target: string): string {
  for (const [entry, key] of Object.entries(ENTRY_TARGETS)) if (key === target) return entry;
  // Any other page by its last path segment (and kind): "insights", "artifacts_skill".
  const [path = "", query = ""] = target.split("?");
  const page = path.split("/").pop() ?? "";
  const kind = new URLSearchParams(query).get("kind");
  const key = (kind ? `${page}_${kind}` : page)
    .toLowerCase()
    .replace(/[^a-z]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40);
  return key || "entry";
}

/**
 * The entries this person hides: the inbox, and the rail destinations by
 * `navItemKey`. Hiding Artifacts hides Apps too, as when Apps was its tab,
 * so a rail trimmed before Apps had its own page stays as it was.
 */
export function hiddenNavEntries(hidden: readonly string[]): {
  inbox: boolean;
  targets: ReadonlySet<string>;
} {
  const entries = hidden.includes("artifacts") ? [...hidden, "apps"] : hidden;
  return {
    inbox: hidden.includes("inbox"),
    targets: new Set(entries.flatMap((entry) => ENTRY_TARGETS[entry] ?? [])),
  };
}

export function useHiddenNavEntries(workspaceId: string) {
  // The last known choice draws at once on a reload (see useSidebarLayout).
  const { options } = useSidebarLayout(workspaceId);
  const saving = useSyncExternalStore(
    subscribe,
    () => savingHidden.get(workspaceId) ?? null,
    () => null,
  );
  return hiddenNavEntries(saving ?? options?.hiddenNavEntries ?? []);
}

/** The hidden entries a removal is saving, per workspace, shown until it's saved. */
const savingHidden = new Map<string, readonly string[]>();
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
function setSaving(workspaceId: string, hidden: readonly string[] | null) {
  if (hidden) savingHidden.set(workspaceId, hidden);
  else savingHidden.delete(workspaceId);
  for (const listener of listeners) listener();
}

/**
 * The hidden entries with `entry` shown (`show`) or hidden, made from the
 * ones `saved` when the change saves, in the entries' own order.
 */
export function hiddenNavEntriesWith(
  saved: readonly string[],
  entry: SidebarNavEntry,
  show: boolean,
): SidebarNavEntry[] {
  return SIDEBAR_NAV_ENTRIES.filter((each) => (each === entry ? !show : saved.includes(each)));
}

/** Whether a rail entry can be removed from the sidebar (hidden): not "New session". */
export function removableNavEntry(key: string): key is SidebarNavEntry {
  return (SIDEBAR_NAV_ENTRIES as readonly string[]).includes(key);
}

/**
 * Remove a built-in entry from this person's sidebar: it hides at once and
 * comes back with Undo, from Customize, or if the change can't be saved.
 * Undefined for callers without a sidebar of their own.
 */
export function useRemoveNavEntry(
  workspaceId: string,
): ((entry: SidebarNavEntry, label: string) => void) | undefined {
  const { layout, options, updateFrom } = useSidebarLayout(workspaceId);
  // The hidden entries as they are now, for an Undo clicked later.
  const latest = useRef<readonly string[]>([]);
  latest.current = options?.hiddenNavEntries ?? [];
  if (layout?.personal.available !== true) return undefined;
  const failed = (error: unknown) =>
    toast.error("Couldn't change the sidebar", { description: userErrorText(error) });
  /**
   * Save the person's hidden entries, `shown` at once. They are made from
   * what is saved when the change's turn comes, in the queue the rail's
   * moves and the Meetings switch share, so none of them undoes another.
   */
  const save = (
    hiddenFrom: (saved: readonly string[]) => readonly string[] | null,
    shown: readonly string[],
  ) => {
    setSaving(workspaceId, shown);
    return updateFrom((saved) => ({
      scope: "personal",
      changes: [
        {
          op: "options",
          hiddenNavEntries: hiddenFrom(saved?.hiddenNavEntries ?? []) as SidebarNavEntry[] | null,
        },
      ],
    })).finally(() => {
      if (savingHidden.get(workspaceId) === shown) setSaving(workspaceId, null);
    });
  };
  return (entry, label) => {
    const before = savingHidden.get(workspaceId) ?? latest.current;
    if (before.includes(entry)) return;
    const next = [...before, entry];
    // Undo shows just this entry again; with nothing else changed since, it
    // puts back the person's own choice, or none (the default's).
    const own = layout.personal.options?.hiddenNavEntries ?? null;
    void save((saved) => (saved.includes(entry) ? [...saved] : [...saved, entry]), next)
      .then(() =>
        toast(`Removed ${label} from your sidebar`, {
          action: {
            label: "Undo",
            onClick: () => {
              const now = savingHidden.get(workspaceId) ?? latest.current;
              void save(
                (saved) => {
                  const restored = saved.filter((hidden) => hidden !== entry);
                  const unchanged =
                    restored.length === before.length &&
                    restored.every((hidden, index) => hidden === before[index]);
                  return unchanged ? own : restored;
                },
                now.filter((hidden) => hidden !== entry),
              ).catch(failed);
            },
          },
        }),
      )
      .catch(failed);
  };
}
