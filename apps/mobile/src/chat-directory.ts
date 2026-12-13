import type { NativePersistenceAdapter } from "@opengeni/react-native";
import { sessionDisplayTitle, type SessionListRow } from "@opengeni/react/session-list-model";
import { sessionTitleIsPending, type SessionListEntry } from "@opengeni/sdk";

export const RECENT_CHATS_KEY = "opengeni.recent-chats.v1";
const RECENT_LIMIT = 50;
type Storage = Pick<NativePersistenceAdapter, "getItem" | "setItem">;
type SavedChat = Pick<
  SessionListEntry,
  "id" | "workspaceId" | "displayTitle" | "parentSessionId" | "updatedAt" | "archived" | "pinned"
>;
export type SearchRow = SavedChat | SessionListRow;

export function searchTitle(row: SearchRow): string {
  return "displayTitle" in row ? row.displayTitle : sessionDisplayTitle(row);
}

function saved(row: SearchRow): SavedChat {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    displayTitle: searchTitle(row),
    parentSessionId: row.parentSessionId,
    updatedAt: row.updatedAt,
    archived: Boolean(row.archived),
    pinned: Boolean(row.pinned),
  };
}

function valid(row: unknown): row is SavedChat {
  if (!row || typeof row !== "object") return false;
  const value = row as Partial<SavedChat>;
  return (
    typeof value.id === "string" &&
    typeof value.workspaceId === "string" &&
    typeof value.displayTitle === "string" &&
    typeof value.updatedAt === "string" &&
    (value.parentSessionId === null || typeof value.parentSessionId === "string") &&
    typeof value.archived === "boolean" &&
    typeof value.pinned === "boolean"
  );
}

/** One signed-in account's directory. Lists and search pages stay in memory;
 * only titles of chats the person actually visited survive an app restart. */
export class ChatDirectory {
  readonly rows = new Map<string, SearchRow>();
  recent: readonly string[] = [];

  constructor(private readonly storage?: Storage) {
    try {
      const parsed: unknown = JSON.parse(storage?.getItem(RECENT_CHATS_KEY) ?? "[]");
      if (!Array.isArray(parsed)) return;
      for (const row of parsed.filter(valid).slice(0, RECENT_LIMIT))
        this.rows.set(row.id, saved(row));
      this.recent = [...this.rows.keys()];
    } catch {
      // A corrupt cache must not prevent opening the menu.
    }
  }

  get recentWorkspaces(): string[] {
    return this.recent.map((id) => this.rows.get(id)!.workspaceId);
  }

  remember(rows: readonly SessionListRow[]): void {
    let changed = false;
    for (const row of rows) {
      const previous = this.rows.get(row.id);
      if (previous === row || (previous && previous.updatedAt > row.updatedAt)) continue;
      this.rows.set(row.id, row);
      if (
        this.recent.includes(row.id) &&
        previous &&
        (searchTitle(previous) !== searchTitle(row) ||
          Boolean(previous.archived) !== Boolean(row.archived) ||
          Boolean(previous.pinned) !== Boolean(row.pinned) ||
          ("title" in previous && sessionTitleIsPending(previous) !== sessionTitleIsPending(row)))
      )
        changed = true;
    }
    if (changed) this.persist();
  }

  visit(row: SessionListRow): void {
    this.remember([row]);
    if (this.recent[0] === row.id) return;
    this.recent = [row.id, ...this.recent.filter((id) => id !== row.id)].slice(0, RECENT_LIMIT);
    this.persist();
  }

  private persist(): void {
    this.storage?.setItem(
      RECENT_CHATS_KEY,
      JSON.stringify(
        this.recent.flatMap((id) => {
          const row = this.rows.get(id)!;
          // A provisional display title can contain a preview of the opening message.
          return "title" in row && sessionTitleIsPending(row) ? [] : [saved(row)];
        }),
      ),
    );
  }
}
