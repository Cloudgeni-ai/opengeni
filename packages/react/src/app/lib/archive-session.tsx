import { toast } from "./toast";
import { apiErrorFacts, userFacingError } from "../../ui/api-error";
import type { AppContextValue } from "../app-context";
import { notifySessionListChanged } from "./session-list-invalidation";
// Type only. Callers pass the chat's sidebar title: importing title code here
// changes the web build's chunk graph (eager-page and chunk-cycle checks).
import type { SessionListRow } from "../../session-list-model";

/** Whether this person can archive chats in the workspace (session control). */
export function canArchiveChat(
  context: Pick<AppContextValue, "accessContext">,
  workspaceId: string,
): boolean {
  const grant = context.accessContext.workspaceGrants.find(
    (candidate) => candidate.workspaceId === workspaceId,
  );
  return (
    !!grant &&
    (grant.permissions.includes("sessions:control") ||
      (grant.permissionMode !== "explicit" && grant.permissions.includes("workspace:admin")))
  );
}

/**
 * "Archive" where this person can archive the chat, otherwise null: people
 * without session control cannot archive, and an archived chat is restored
 * from its own notice (see ReadOnlySessionNotice).
 */
export function archiveActionLabel(
  context: Pick<AppContextValue, "accessContext">,
  chat: Pick<SessionListRow, "archived" | "workspaceId">,
): "Archive" | null {
  return !chat.archived && canArchiveChat(context, chat.workspaceId) ? "Archive" : null;
}

/** The one name for exempting a chat from idle archiving, everywhere it shows. */
export const NEVER_ARCHIVE_LABEL = "Never archive automatically";

/** Whether the chat is kept from idle archiving, on servers that archive idle chats. */
export function neverArchivedAutomatically(
  context: Pick<AppContextValue, "clientConfig">,
  chat: Pick<SessionListRow, "archived" | "retention">,
): boolean {
  return (
    chat.retention?.keepLive === true &&
    !chat.archived &&
    !chat.retention.archive &&
    Boolean(context.clientConfig.sessionArchive)
  );
}

/**
 * Whether {@link NEVER_ARCHIVE_LABEL} is on for a chat, or null where the
 * choice does not apply: the server never archives idle chats, the chat is
 * archived already, or this person can't change it.
 */
export function neverArchiveChoice(
  context: Pick<AppContextValue, "accessContext" | "clientConfig">,
  chat: Pick<SessionListRow, "archived" | "retention" | "workspaceId">,
): boolean | null {
  if (!chat.retention || chat.archived || chat.retention.archive) return null;
  if (!context.clientConfig.sessionArchive || !canArchiveChat(context, chat.workspaceId)) {
    return null;
  }
  return chat.retention.keepLive;
}

/** Saves the choice and shows it wherever the chat is on screen or listed. */
export async function saveNeverArchive(
  context: AppContextValue,
  chat: Pick<SessionListRow, "id" | "workspaceId">,
  keepLive: boolean,
): Promise<boolean> {
  const updated = await context.client.updateSessionRetention(chat.workspaceId, chat.id, {
    keepLive,
  });
  const { retention } = updated;
  context.setSession((current) =>
    current?.id === updated.id && current.workspaceId === updated.workspaceId
      ? { ...current, retention }
      : current,
  );
  notifySessionListChanged({ workspaceId: chat.workspaceId, sessionId: chat.id, retention });
  toast.success(
    keepLive
      ? "This chat is never archived automatically"
      : "This chat can be archived automatically",
  );
  return retention?.keepLive === true;
}

/** How long Undo is offered; the server accepts it for a little longer. */
export const ARCHIVE_UNDO_MS = 10_000;

/**
 * What keeps a chat live (the server's `session_archive_blocked`): something
 * set up on purpose, a chat kept from idle archiving (`keep_live`), or a
 * sub-chat still in use (`active_sub_chat`, with why).
 */
type ArchiveBlocker = {
  kind: string;
  sessionId: string;
  title?: string | null;
  reason?: string;
};

function archiveBlockers(error: unknown): ArchiveBlocker[] | null {
  if (apiErrorFacts(error).code !== "session_archive_blocked") return null;
  const body = (error as { body?: unknown }).body;
  try {
    const blockers: unknown = typeof body === "string" ? JSON.parse(body)?.blockers : null;
    if (!Array.isArray(blockers)) return [];
    return blockers.filter(
      (blocker): blocker is ArchiveBlocker =>
        typeof blocker?.kind === "string" && typeof blocker?.sessionId === "string",
    );
  } catch {
    return [];
  }
}

type Confirmed = { active: readonly string[]; kept: readonly string[] };
const NOTHING_CONFIRMED: Confirmed = { active: [], kept: [] };

/**
 * Sub-chats the person chose to archive too ("Archive all" on the notice), by
 * workspace and chat. The archive that `rerun` starts takes them synchronously
 * (requestSessionArchive reads them before its first await).
 */
const confirmedSubChats = new Map<string, Confirmed>();

function archiveKey(chat: Pick<SessionListRow, "id" | "workspaceId">) {
  return `${chat.workspaceId}/${chat.id}`;
}

function takeConfirmed(chat: Pick<SessionListRow, "id" | "workspaceId">): Confirmed {
  const key = archiveKey(chat);
  const confirmed = confirmedSubChats.get(key);
  confirmedSubChats.delete(key);
  return confirmed ?? NOTHING_CONFIRMED;
}

/** What to change first, by what keeps the chat live, in the server's own words. */
const SET_UP_ON_PURPOSE: Record<string, string> = {
  scheduled_task:
    "A scheduled task runs in this chat. Delete the task or let it start new chats first.",
  site_sign_in: "A site sign-in keeps itself signed in through this chat. Remove it first.",
  imported: "Imported chats are already stored read-only.",
};

/**
 * Why the chat was not archived, for the person. The server's sentence, except
 * where it tells an agent which ids to confirm: this app confirms those itself.
 */
function refusalText(blockers: readonly ArchiveBlocker[], serverMessage: string): string {
  const confirmable = blockers.filter(
    (blocker) => blocker.kind === "keep_live" || blocker.kind === "active_sub_chat",
  );
  if (confirmable.length === 0) return serverMessage;
  const kinds = new Set(blockers.map((blocker) => blocker.kind));
  const reasons = [...kinds].flatMap((kind) => SET_UP_ON_PURPOSE[kind] ?? []);
  if (reasons.length === 0) {
    reasons.push(
      kinds.has("active_sub_chat")
        ? "It has sub-chats still in use."
        : `“${NEVER_ARCHIVE_LABEL}” is on. Turn it off first.`,
    );
  }
  return `This chat can't be archived. ${reasons.join(" ")}`;
}

/** The confirmed sub-chats plus those a refusal named, by kind. */
function confirming(confirmed: Confirmed, blockers: readonly ArchiveBlocker[]): Confirmed {
  const ids = (kind: string) =>
    blockers.filter((blocker) => blocker.kind === kind).map((blocker) => blocker.sessionId);
  return {
    active: [...new Set([...confirmed.active, ...ids("active_sub_chat")])],
    kept: [...new Set([...confirmed.kept, ...ids("keep_live")])],
  };
}

const ACTIVE_REASON: Record<string, string> = {
  running: "running",
  waiting: "waiting for input",
  goal: "working on a goal",
  messaged: "in use",
  paused: "paused",
  blocked: "blocked",
};

/** How many sub-chats the notice names; the rest are counted. */
const SUB_CHATS_NAMED = 3;

/** "“Owner” (in use), “Worker” (running) and 2 more", for the notice. */
export function subChatsSentence(blockers: readonly ArchiveBlocker[]): string {
  const named = blockers.slice(0, SUB_CHATS_NAMED).map((blocker) => {
    const reason =
      blocker.kind === "keep_live"
        ? "never archived automatically"
        : (ACTIVE_REASON[blocker.reason ?? ""] ?? "in use");
    const name = blocker.title?.trim() ? quotedChatName(blocker.title) : "An untitled chat";
    return `${name} (${reason})`;
  });
  const more = blockers.length - named.length;
  if (more > 0) named.push(`${more} more`);
  return named.length > 1
    ? `${named.slice(0, -1).join(", ")} and ${named.at(-1)}`
    : (named[0] ?? "");
}

/** The notice's title: how many sub-chats need the person's word, and why. */
function subChatsTitle(blockers: readonly ArchiveBlocker[]): string {
  const one = blockers.length === 1;
  const count = one ? "A sub-chat is" : `${blockers.length} sub-chats are`;
  const kept = blockers.filter((blocker) => blocker.kind === "keep_live").length;
  if (kept === 0) return `${count} still in use.`;
  if (kept === blockers.length) return `${count} never archived automatically.`;
  return `${count} still in use or never archived automatically.`;
}

/**
 * Archive a chat for everyone, or bring it back (`archived: false`): Undo
 * within the few seconds it is offered, or Restore later, which puts stored
 * content back in the background. Archiving shows a notice with Undo.
 *
 * "Never archive automatically" on the chat itself does not stand in the way:
 * the person just archived it, so the archive confirms it (the mark stays, also
 * after Undo or Restore). When sub-chats are still in use or kept that way
 * themselves, the notice says how many and which, and archives them too only
 * if the person chooses "Archive all" ("Archive both" for one). Other errors are thrown for the
 * caller; a refusal that says what keeps the chat live is thrown as that
 * sentence.
 */
export async function requestSessionArchive(
  context: AppContextValue,
  chat: Pick<SessionListRow, "id" | "workspaceId">,
  archived: boolean,
  /** The chat's sidebar title (sessionDisplayTitle), named in the notice. */
  chatTitle: string,
  /** Runs the caller's own archive again: `false` for Undo, `true` for Archive all. */
  rerun?: (archived: boolean) => void,
) {
  const accepted = context.captureWorkspaceInvocation(chat.workspaceId);
  if (!accepted) return null;
  let confirmed = archived ? takeConfirmed(chat) : NOTHING_CONFIRMED;
  const send = () =>
    context.client.updateSessionArchive(chat.workspaceId, chat.id, {
      archived,
      ...(confirmed.active.length ? { confirmActiveSubChats: [...confirmed.active] } : {}),
      ...(confirmed.kept.length ? { confirmKeepLive: [...confirmed.kept] } : {}),
    });
  let updated: Awaited<ReturnType<AppContextValue["client"]["updateSessionArchive"]>>;
  try {
    try {
      updated = await send();
    } catch (error) {
      const blockers = archiveBlockers(error);
      const onlyItsOwnMark =
        !!blockers?.length &&
        blockers.every((blocker) => blocker.kind === "keep_live" && blocker.sessionId === chat.id);
      if (!archived || !onlyItsOwnMark || confirmed.kept.includes(chat.id)) throw error;
      confirmed = confirming(confirmed, blockers);
      updated = await send();
    }
  } catch (error) {
    const blockers = archiveBlockers(error);
    const answerable = blockers?.every(
      (blocker) =>
        blocker.kind === "active_sub_chat" ||
        (blocker.kind === "keep_live" && !confirmed.kept.includes(blocker.sessionId)),
    );
    const subChats = blockers?.filter((blocker) => blocker.sessionId !== chat.id) ?? [];
    if (archived && rerun && answerable && subChats.length > 0) {
      if (!context.ownsWorkspaceInvocation(chat.workspaceId, accepted)) return null;
      const next = confirming(confirmed, blockers ?? []);
      let chosen = false;
      const them = subChats.length === 1 ? "it" : "them";
      const stops = subChats.some((blocker) => blocker.kind === "active_sub_chat");
      toast.warning(subChatsTitle(subChats), {
        description: `${subChatsSentence(subChats)}. Archiving ${quotedChatName(chatTitle)} ${stops ? "stops" : "archives"} ${them} too.`,
        // Stays until the person decides; it is not a passing notice.
        duration: Number.POSITIVE_INFINITY,
        action: {
          label: subChats.length === 1 ? "Archive both" : "Archive all",
          onClick: () => {
            if (chosen || !context.ownsWorkspaceInvocation(chat.workspaceId, accepted)) return;
            chosen = true;
            confirmedSubChats.set(archiveKey(chat), next);
            rerun(true);
            // Still there: that archive didn't start, so nothing is confirmed.
            confirmedSubChats.delete(archiveKey(chat));
          },
        },
        cancel: {
          label: subChats.length === 1 ? "Keep both" : "Keep them",
          onClick: () => undefined,
        },
      });
      return null;
    }
    const { code, serverMessage } = apiErrorFacts(error);
    if (
      serverMessage &&
      (blockers ||
        code === "session_archive_final" ||
        code === "session_archive_busy" ||
        code === "session_archive_restore_root")
    ) {
      throw userFacingError(error, blockers ? refusalText(blockers, serverMessage) : serverMessage);
    }
    throw error;
  }
  if (!context.ownsWorkspaceInvocation(chat.workspaceId, accepted)) return null;
  if (archived) {
    toast(`Archived ${quotedChatName(chatTitle)}`, {
      description:
        "In a few seconds it moves to long-term storage. You can still read and search it under Archived, and restore it from there.",
      duration: ARCHIVE_UNDO_MS,
      ...(rerun ? { action: { label: "Undo", onClick: () => rerun(false) } } : {}),
    });
  } else if (updated.retention?.archive?.restoring) {
    toast.success(`Restoring ${quotedChatName(chatTitle)}`, {
      description: "Its content is coming back from long-term storage. It can continue soon.",
    });
  } else toast.success("Archive undone.");
  return updated;
}

const CHAT_NAME_MAX = 60;

/** A chat's sidebar title in quotes, shortened to fit a dialog title. */
export function quotedChatName(sidebarTitle: string): string {
  const title = sidebarTitle.trim();
  if (!title) return "this chat";
  const characters = Array.from(title);
  const short =
    characters.length > CHAT_NAME_MAX
      ? `${characters
          .slice(0, CHAT_NAME_MAX - 1)
          .join("")
          .trimEnd()}…`
      : title;
  return `“${short}”`;
}
