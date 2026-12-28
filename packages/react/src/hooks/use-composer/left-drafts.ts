import type { ComposerDraft, SaveComposerDraftRequest } from "@opengeni/sdk";
import type { useEmbeddedSession } from "../../session-context";
import { draftContentKey } from "./draft-payload";

/** Re-reads a save makes after "draft changed" before giving up on it. */
export const DRAFT_CONFLICT_REREADS = 3;

/** The revision and content of a composer's latest accepted save. */
export type SettledDraftWrite = { revision: number; content: string };

/** Saves of an edit whose composer left the chat, per chat, while they run. */
export const leftDraftSaves = new Map<string, Promise<void>>();

/**
 * Draft content this page asked the server to save, per chat, newest last.
 * A newer draft holding one of these is this page's own write (a lost reply,
 * or a save that landed after a remount), not another device's.
 */
const pageDraftWrites = new Map<string, string[]>();

const PAGE_DRAFT_WRITES_PER_CHAT = 8;

const PAGE_DRAFT_WRITE_CHATS = 64;

export function rememberPageDraftWrite(chatKey: string, content: string): void {
  const writes = (pageDraftWrites.get(chatKey) ?? []).filter((write) => write !== content);
  writes.push(content);
  pageDraftWrites.delete(chatKey);
  pageDraftWrites.set(chatKey, writes.slice(-PAGE_DRAFT_WRITES_PER_CHAT));
  if (pageDraftWrites.size > PAGE_DRAFT_WRITE_CHATS) {
    const oldest = pageDraftWrites.keys().next().value;
    if (oldest !== undefined) pageDraftWrites.delete(oldest);
  }
}

export function isPageDraftWrite(chatKey: string, content: string): boolean {
  return pageDraftWrites.get(chatKey)?.includes(content) ?? false;
}

/**
 * The draft revision a Send names, from the save base and the send basis
 * (the newest revision this page saved or showed). A save base newer than
 * the basis is another device's draft this page never showed (`behind`):
 * Send goes ahead from the basis without saving, so the server keeps that
 * draft. The basis is 0 when this page has only seen that no draft exists.
 */
export function sendDraftBasis(
  base: ComposerDraft | null,
  basis: number | null,
): { revision: number | undefined; behind: boolean } {
  if (!base) return { revision: undefined, behind: false };
  if (basis !== null && basis < base.revision) return { revision: basis, behind: true };
  return { revision: base.revision, behind: false };
}

/** How long reading a chat's draft waits for such a save before reading anyway. */
export const LEFT_DRAFT_SAVE_WAIT_MS = 3_000;

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export type UnsavedComposerDraft = {
  client: Pick<ReturnType<typeof useEmbeddedSession>["client"], "saveComposerDraft">;
  workspaceId: string;
  sessionId: string;
  payload: SaveComposerDraftRequest;
};

/**
 * Save the edit a composer had not saved yet as it leaves a chat. It runs
 * after the saves already under way, on the revision the last of them left,
 * so it never needs to overwrite anything: a draft that moved on meanwhile
 * (a Send, another tab) keeps what it has.
 */
export function saveLeftDraft(
  unsaved: { current: UnsavedComposerDraft | null },
  settledWrites: Map<string, SettledDraftWrite>,
  previousSaves: Promise<void>,
): void {
  const left = unsaved.current;
  unsaved.current = null;
  if (!left) return;
  const chatKey = `${left.workspaceId}\u0000${left.sessionId}`;
  const content = draftContentKey(left.payload);
  const save = previousSaves
    .catch(() => undefined)
    .then(async () => {
      // Revisions only grow: a newer one here is this composer's own save
      // that landed after the edit was made.
      const settled = settledWrites.get(chatKey);
      const base = left.payload.expectedRevision;
      if (settled && settled.revision >= base && settled.content === content) return;
      const request = {
        ...left.payload,
        expectedRevision: Math.max(settled?.revision ?? base, base),
      };
      rememberPageDraftWrite(chatKey, content);
      const saved = await left.client.saveComposerDraft(left.workspaceId, left.sessionId, request, {
        keepalive: true,
      });
      settledWrites.set(chatKey, { revision: saved.revision, content });
    })
    .catch(() => undefined)
    .finally(() => {
      if (leftDraftSaves.get(chatKey) === save) leftDraftSaves.delete(chatKey);
    });
  leftDraftSaves.set(chatKey, save);
}
