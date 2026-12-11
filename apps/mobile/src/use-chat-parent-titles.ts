import { chatParentPageOptions } from "@opengeni/react/chat-search";
import { sessionDisplayTitle } from "@opengeni/react/session-list-model";
import type { ChatSession as Session, OpenGeniClient } from "@opengeni/sdk";
import type { ChatClient } from "@opengeni/sdk";
import { useEffect, useRef, useState } from "react";

import { parentsToRead, type ChatSearchHit } from "./chat-search";

/**
 * Reads the chats that listed sub-agent chats belong to, when the menu
 * doesn't know them, so each row can say which chat it is in (as ⌘K does on
 * the web): one request per workspace, each parent asked for once.
 */
export function useChatParentTitles(
  client: ChatClient<OpenGeniClient>,
  hits: readonly ChatSearchHit[],
  known: ReadonlyMap<string, string>,
): ReadonlyMap<string, string> {
  const [read, setRead] = useState<ReadonlyMap<string, string>>(() => new Map());
  const asked = useRef(new Set<string>());
  // Reads outlive a changed query (the next one may list the same chats) but not the menu.
  const reads = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    reads.current = controller;
    const askedHere = asked.current;
    return () => {
      controller.abort();
      // Reads cut short count as never asked, so a menu shown again asks again.
      askedHere.clear();
    };
  }, []);
  useEffect(() => {
    const signal = reads.current?.signal;
    if (!signal || signal.aborted) return;
    const wanted = parentsToRead(hits, new Map([...known, ...read]), asked.current);
    for (const [workspaceId, parentIds] of wanted) {
      for (const parentId of parentIds) asked.current.add(parentId);
      client
        .listSessionPage(workspaceId, chatParentPageOptions(parentIds, signal))
        .then((page) => {
          if (signal.aborted) return;
          // Only the chats asked for: an older server may answer with a plain page.
          const wantedIds = new Set(parentIds);
          const rows: Session[] = [...page.pinned, ...page.sessions].filter((row) =>
            wantedIds.has(row.id),
          );
          if (rows.length === 0) return;
          setRead((current) => {
            const next = new Map(current);
            for (const row of rows) next.set(row.id, sessionDisplayTitle(row));
            return next;
          });
        })
        .catch(() => {
          // The rows show without their parent's name; a later search asks again.
          for (const parentId of parentIds) asked.current.delete(parentId);
        });
    }
  }, [client, hits, known, read]);
  return read;
}
